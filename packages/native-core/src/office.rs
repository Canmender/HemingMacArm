use quick_xml::events::Event;
use quick_xml::Reader;
use serde::Serialize;
use std::collections::HashMap;
use std::io::{Cursor, Read};
use zip::ZipArchive;

const MAX_SHEET_ROWS: usize = 300;
const MAX_SHEET_COLUMNS: usize = 80;
const MAX_SLIDES: usize = 80;
const MAX_BLOCKS: usize = 500;

#[derive(Debug, Clone, Serialize)]
pub struct PreviewRun {
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub bold: Option<bool>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub italic: Option<bool>,
}

#[derive(Debug, Clone, Serialize)]
pub struct PreviewTableCell {
    pub text: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub row: Option<usize>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub col: Option<usize>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "type")]
pub enum PreviewBlock {
    #[serde(rename = "heading")]
    Heading {
        level: u8,
        text: String,
        runs: Vec<PreviewRun>,
    },
    #[serde(rename = "paragraph")]
    Paragraph { text: String, runs: Vec<PreviewRun> },
    #[serde(rename = "table")]
    Table { rows: Vec<Vec<PreviewTableCell>> },
}

#[derive(Debug, Clone, Serialize)]
pub struct PreviewCell {
    pub row: usize,
    pub col: usize,
    pub text: String,
}

#[derive(Debug, Clone, Serialize)]
pub struct PreviewSheet {
    pub name: String,
    pub rows: Vec<Vec<PreviewCell>>,
    pub columns: usize,
    #[serde(rename = "rowCount")]
    pub row_count: usize,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize)]
pub struct PreviewSlide {
    pub index: usize,
    pub title: String,
    pub width: u32,
    pub height: u32,
    pub elements: Vec<serde_json::Value>,
    pub blocks: Vec<PreviewBlock>,
}

#[derive(Debug, Clone, Serialize)]
#[serde(untagged)]
pub enum OfficePreviewResult {
    Spreadsheet {
        ok: bool,
        kind: &'static str,
        sheets: Vec<PreviewSheet>,
    },
    Presentation {
        ok: bool,
        kind: &'static str,
        slides: Vec<PreviewSlide>,
    },
    Document {
        ok: bool,
        kind: &'static str,
        blocks: Vec<PreviewBlock>,
    },
    Error {
        ok: bool,
        error: String,
    },
}

fn read_zip_text(archive: &mut ZipArchive<Cursor<&[u8]>>, name: &str) -> Option<String> {
    let mut file = archive.by_name(name).ok()?;
    let mut out = String::new();
    file.read_to_string(&mut out).ok()?;
    Some(out)
}

fn local_name(raw: &[u8]) -> &[u8] {
    match raw.iter().rposition(|&b| b == b':') {
        Some(pos) => &raw[pos + 1..],
        None => raw,
    }
}

fn parse_docx_blocks(xml: &str) -> Vec<PreviewBlock> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(false);
    let mut blocks = Vec::new();
    let mut in_table = false;
    let mut in_tr = false;
    let mut in_tc = false;
    let mut in_p = false;
    let mut in_t = false;
    let mut heading_level: Option<u8> = None;
    let mut cur_p_text = String::new();
    let mut cur_cell_text = String::new();
    let mut cur_row: Vec<PreviewTableCell> = Vec::new();
    let mut cur_table: Vec<Vec<PreviewTableCell>> = Vec::new();

    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => {
                let qname = e.name();
                let name = local_name(qname.as_ref());
                match name {
                    b"tbl" => {
                        in_table = true;
                        cur_table.clear();
                    }
                    b"tr" if in_table => {
                        in_tr = true;
                        cur_row.clear();
                    }
                    b"tc" if in_tr => {
                        in_tc = true;
                        cur_cell_text.clear();
                    }
                    b"p" => {
                        in_p = true;
                        heading_level = None;
                        cur_p_text.clear();
                    }
                    b"t" if in_p => {
                        in_t = true;
                    }
                    _ => {}
                }
            }
            Ok(Event::Empty(e)) => {
                let qname = e.name();
                let name = local_name(qname.as_ref());
                if name == b"pStyle" && in_p {
                    for attr in e.attributes().flatten() {
                        if local_name(attr.key.as_ref()) == b"val" {
                            if let Ok(val) = attr.unescape_value() {
                                let low = val.to_lowercase();
                                if let Some(rest) = low.strip_prefix("heading") {
                                    if let Ok(lv) = rest.trim().parse::<u8>() {
                                        heading_level = Some(lv.clamp(1, 6));
                                    }
                                } else if low == "title" {
                                    heading_level = Some(1);
                                }
                            }
                        }
                    }
                } else if name == b"br" && in_p {
                    cur_p_text.push('\n');
                } else if name == b"tab" && in_p {
                    cur_p_text.push('\t');
                }
            }
            Ok(Event::Text(e)) if in_t => {
                if let Ok(t) = e.unescape() {
                    cur_p_text.push_str(&t);
                }
            }
            Ok(Event::End(e)) => {
                let qname = e.name();
                let name = local_name(qname.as_ref());
                match name {
                    b"t" => in_t = false,
                    b"p" => {
                        in_p = false;
                        let trimmed = cur_p_text.trim();
                        if !trimmed.is_empty() {
                            if in_tc {
                                if !cur_cell_text.is_empty() {
                                    cur_cell_text.push('\n');
                                }
                                cur_cell_text.push_str(trimmed);
                            } else if blocks.len() < MAX_BLOCKS {
                                let runs = vec![PreviewRun {
                                    text: trimmed.to_string(),
                                    bold: heading_level.map(|_| true),
                                    italic: None,
                                }];
                                if let Some(level) = heading_level {
                                    blocks.push(PreviewBlock::Heading {
                                        level,
                                        text: trimmed.to_string(),
                                        runs,
                                    });
                                } else {
                                    blocks.push(PreviewBlock::Paragraph {
                                        text: trimmed.to_string(),
                                        runs,
                                    });
                                }
                            }
                        }
                        cur_p_text.clear();
                    }
                    b"tc" if in_tc => {
                        in_tc = false;
                        cur_row.push(PreviewTableCell {
                            text: cur_cell_text.trim().to_string(),
                            row: None,
                            col: None,
                        });
                    }
                    b"tr" if in_tr => {
                        in_tr = false;
                        if !cur_row.is_empty() {
                            cur_table.push(std::mem::take(&mut cur_row));
                        }
                    }
                    b"tbl" if in_table => {
                        in_table = false;
                        if !cur_table.is_empty() && blocks.len() < MAX_BLOCKS {
                            blocks.push(PreviewBlock::Table {
                                rows: std::mem::take(&mut cur_table),
                            });
                        }
                    }
                    _ => {}
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
    }
    blocks
}

fn col_letters_to_index(cell_ref: &str) -> usize {
    let mut idx: usize = 0;
    for ch in cell_ref.bytes() {
        if ch.is_ascii_alphabetic() {
            idx = idx * 26 + ((ch.to_ascii_uppercase() - b'A') as usize + 1);
        } else {
            break;
        }
    }
    idx.saturating_sub(1)
}

fn parse_shared_strings(xml: &str) -> Vec<String> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(false);
    let mut out = Vec::new();
    let mut in_si = false;
    let mut in_t = false;
    let mut cur = String::new();
    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => match local_name(e.name().as_ref()) {
                b"si" => {
                    in_si = true;
                    cur.clear();
                }
                b"t" if in_si => in_t = true,
                _ => {}
            },
            Ok(Event::Text(e)) if in_t => {
                if let Ok(t) = e.unescape() {
                    cur.push_str(&t);
                }
            }
            Ok(Event::End(e)) => match local_name(e.name().as_ref()) {
                b"t" => in_t = false,
                b"si" => {
                    in_si = false;
                    out.push(cur.clone());
                }
                _ => {}
            },
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
    }
    out
}

fn parse_xlsx_sheets(archive: &mut ZipArchive<Cursor<&[u8]>>) -> Vec<PreviewSheet> {
    let shared = read_zip_text(archive, "xl/sharedStrings.xml")
        .map(|xml| parse_shared_strings(&xml))
        .unwrap_or_default();

    // 尝试从 workbook.xml 读工作表名
    let mut sheet_names: Vec<String> = Vec::new();
    if let Some(wb_xml) = read_zip_text(archive, "xl/workbook.xml") {
        let mut reader = Reader::from_str(&wb_xml);
        loop {
            match reader.read_event() {
                Ok(Event::Empty(e)) | Ok(Event::Start(e)) => {
                    if local_name(e.name().as_ref()) == b"sheet" {
                        for attr in e.attributes().flatten() {
                            if local_name(attr.key.as_ref()) == b"name" {
                                if let Ok(v) = attr.unescape_value() {
                                    sheet_names.push(v.to_string());
                                }
                            }
                        }
                    }
                }
                Ok(Event::Eof) | Err(_) => break,
                _ => {}
            }
        }
    }

    let mut sheet_paths: Vec<String> = (0..archive.len())
        .filter_map(|i| {
            let name = archive.by_index(i).ok()?.name().to_string();
            if name.starts_with("xl/worksheets/sheet") && name.ends_with(".xml") {
                Some(name)
            } else {
                None
            }
        })
        .collect();
    sheet_paths.sort();

    let mut sheets = Vec::new();
    for (idx, path) in sheet_paths.iter().enumerate() {
        let Some(xml) = read_zip_text(archive, path) else {
            continue;
        };
        let mut reader = Reader::from_str(&xml);
        reader.config_mut().trim_text(false);

        let mut rows: Vec<Vec<PreviewCell>> = Vec::new();
        let mut cur_row: Vec<PreviewCell> = Vec::new();
        let mut cur_row_idx: usize = 0;
        let mut cur_col_idx: usize = 0;
        let mut cell_type = String::new();
        let mut in_v = false;
        let mut in_t = false;
        let mut cur_val = String::new();
        let mut max_col: usize = 0;
        let mut total_rows: usize = 0;

        loop {
            match reader.read_event() {
                Ok(Event::Start(e)) => match local_name(e.name().as_ref()) {
                    b"row" => {
                        total_rows += 1;
                        cur_row.clear();
                        cur_row_idx = total_rows.saturating_sub(1);
                    }
                    b"c" => {
                        cell_type.clear();
                        cur_val.clear();
                        cur_col_idx = cur_row.len();
                        for attr in e.attributes().flatten() {
                            let k = local_name(attr.key.as_ref());
                            if k == b"r" {
                                if let Ok(v) = attr.unescape_value() {
                                    cur_col_idx = col_letters_to_index(&v);
                                }
                            } else if k == b"t" {
                                if let Ok(v) = attr.unescape_value() {
                                    cell_type = v.to_string();
                                }
                            }
                        }
                    }
                    b"v" => in_v = true,
                    b"t" => in_t = true,
                    _ => {}
                },
                Ok(Event::Text(e)) if in_v || in_t => {
                    if let Ok(t) = e.unescape() {
                        cur_val.push_str(&t);
                    }
                }
                Ok(Event::End(e)) => match local_name(e.name().as_ref()) {
                    b"v" => in_v = false,
                    b"t" => in_t = false,
                    b"c" => {
                        if cur_col_idx < MAX_SHEET_COLUMNS {
                            let text = if cell_type == "s" {
                                cur_val
                                    .trim()
                                    .parse::<usize>()
                                    .ok()
                                    .and_then(|i| shared.get(i))
                                    .cloned()
                                    .unwrap_or_default()
                            } else {
                                cur_val.trim().to_string()
                            };
                            if !text.is_empty() {
                                max_col = max_col.max(cur_col_idx + 1);
                                cur_row.push(PreviewCell {
                                    row: cur_row_idx,
                                    col: cur_col_idx,
                                    text,
                                });
                            }
                        }
                    }
                    b"row" => {
                        if !cur_row.is_empty() && rows.len() < MAX_SHEET_ROWS {
                            rows.push(std::mem::take(&mut cur_row));
                        }
                    }
                    _ => {}
                },
                Ok(Event::Eof) | Err(_) => break,
                _ => {}
            }
        }

        let name = sheet_names
            .get(idx)
            .cloned()
            .unwrap_or_else(|| format!("Sheet{}", idx + 1));
        sheets.push(PreviewSheet {
            name,
            truncated: total_rows > MAX_SHEET_ROWS,
            row_count: total_rows,
            columns: max_col,
            rows,
        });
    }
    sheets
}

fn parse_pptx_slides(archive: &mut ZipArchive<Cursor<&[u8]>>) -> Vec<PreviewSlide> {
    let mut slide_entries: Vec<(usize, String)> = (0..archive.len())
        .filter_map(|i| {
            let name = archive.by_index(i).ok()?.name().to_string();
            let rest = name.strip_prefix("ppt/slides/slide")?.strip_suffix(".xml")?;
            let num = rest.parse::<usize>().ok()?;
            Some((num, name))
        })
        .collect();
    slide_entries.sort_by_key(|(n, _)| *n);

    let mut slides = Vec::new();
    for (num, path) in slide_entries.into_iter().take(MAX_SLIDES) {
        let Some(xml) = read_zip_text(archive, &path) else {
            continue;
        };
        let mut reader = Reader::from_str(&xml);
        reader.config_mut().trim_text(false);
        let mut blocks = Vec::new();
        let mut in_p = false;
        let mut in_t = false;
        let mut cur_p = String::new();
        loop {
            match reader.read_event() {
                Ok(Event::Start(e)) => match local_name(e.name().as_ref()) {
                    b"p" => {
                        in_p = true;
                        cur_p.clear();
                    }
                    b"t" if in_p => in_t = true,
                    _ => {}
                },
                Ok(Event::Text(e)) if in_t => {
                    if let Ok(t) = e.unescape() {
                        cur_p.push_str(&t);
                    }
                }
                Ok(Event::End(e)) => match local_name(e.name().as_ref()) {
                    b"t" => in_t = false,
                    b"p" => {
                        in_p = false;
                        let trimmed = cur_p.trim();
                        if !trimmed.is_empty() && blocks.len() < MAX_BLOCKS {
                            let is_first = blocks.is_empty();
                            let runs = vec![PreviewRun {
                                text: trimmed.to_string(),
                                bold: if is_first { Some(true) } else { None },
                                italic: None,
                            }];
                            if is_first {
                                blocks.push(PreviewBlock::Heading {
                                    level: 2,
                                    text: trimmed.to_string(),
                                    runs,
                                });
                            } else {
                                blocks.push(PreviewBlock::Paragraph {
                                    text: trimmed.to_string(),
                                    runs,
                                });
                            }
                        }
                    }
                    _ => {}
                },
                Ok(Event::Eof) | Err(_) => break,
                _ => {}
            }
        }
        let title = blocks
            .first()
            .map(|b| match b {
                PreviewBlock::Heading { text, .. } | PreviewBlock::Paragraph { text, .. } => {
                    text.clone()
                }
                PreviewBlock::Table { .. } => format!("第 {num} 页"),
            })
            .unwrap_or_else(|| format!("第 {num} 页"));
        slides.push(PreviewSlide {
            index: num,
            title,
            width: 960,
            height: 540,
            elements: Vec::new(),
            blocks,
        });
    }
    slides
}

fn parse_generic_xml_blocks(xml: &str) -> Vec<PreviewBlock> {
    let mut reader = Reader::from_str(xml);
    reader.config_mut().trim_text(false);
    let mut blocks = Vec::new();
    let mut cur = String::new();
    let mut in_text_block = false;
    loop {
        match reader.read_event() {
            Ok(Event::Start(e)) => {
                let qname = e.name();
                let n = local_name(qname.as_ref());
                if matches!(n, b"p" | b"h" | b"h1" | b"h2" | b"h3" | b"li") {
                    in_text_block = true;
                    cur.clear();
                }
            }
            Ok(Event::Text(e)) if in_text_block => {
                if let Ok(t) = e.unescape() {
                    cur.push_str(&t);
                }
            }
            Ok(Event::End(e)) => {
                let qname = e.name();
                let n = local_name(qname.as_ref());
                if matches!(n, b"p" | b"h" | b"h1" | b"h2" | b"h3" | b"li") {
                    in_text_block = false;
                    let trimmed = cur.trim();
                    if !trimmed.is_empty() && blocks.len() < MAX_BLOCKS {
                        blocks.push(PreviewBlock::Paragraph {
                            text: trimmed.to_string(),
                            runs: vec![PreviewRun {
                                text: trimmed.to_string(),
                                bold: None,
                                italic: None,
                            }],
                        });
                    }
                }
            }
            Ok(Event::Eof) | Err(_) => break,
            _ => {}
        }
    }
    blocks
}

pub fn preview_office_bytes(bytes: &[u8], ext: &str) -> OfficePreviewResult {
    let low = ext.trim().trim_start_matches('.').to_lowercase();
    let cursor = Cursor::new(bytes);
    let Ok(mut archive) = ZipArchive::new(cursor) else {
        return OfficePreviewResult::Error {
            ok: false,
            error: format!("无法打开 Office 压缩包（.{low}）"),
        };
    };

    match low.as_str() {
        "docx" => {
            let Some(xml) = read_zip_text(&mut archive, "word/document.xml") else {
                return OfficePreviewResult::Error {
                    ok: false,
                    error: "Word 文档缺少 word/document.xml".to_string(),
                };
            };
            OfficePreviewResult::Document {
                ok: true,
                kind: "document",
                blocks: parse_docx_blocks(&xml),
            }
        }
        "xlsx" => {
            let sheets = parse_xlsx_sheets(&mut archive);
            OfficePreviewResult::Spreadsheet {
                ok: true,
                kind: "spreadsheet",
                sheets,
            }
        }
        "pptx" => {
            let slides = parse_pptx_slides(&mut archive);
            OfficePreviewResult::Presentation {
                ok: true,
                kind: "presentation",
                slides,
            }
        }
        "odt" | "odp" | "ods" => {
            let Some(xml) = read_zip_text(&mut archive, "content.xml") else {
                return OfficePreviewResult::Error {
                    ok: false,
                    error: "ODF 文档缺少 content.xml".to_string(),
                };
            };
            OfficePreviewResult::Document {
                ok: true,
                kind: "document",
                blocks: parse_generic_xml_blocks(&xml),
            }
        }
        "epub" => {
            let mut html_files: Vec<String> = (0..archive.len())
                .filter_map(|i| {
                    let name = archive.by_index(i).ok()?.name().to_string();
                    if name.ends_with(".xhtml") || name.ends_with(".html") || name.ends_with(".htm") {
                        Some(name)
                    } else {
                        None
                    }
                })
                .collect();
            html_files.sort();
            let mut blocks = Vec::new();
            for name in html_files {
                if blocks.len() >= MAX_BLOCKS {
                    break;
                }
                if let Some(xml) = read_zip_text(&mut archive, &name) {
                    blocks.extend(parse_generic_xml_blocks(&xml));
                }
            }
            blocks.truncate(MAX_BLOCKS);
            OfficePreviewResult::Document {
                ok: true,
                kind: "document",
                blocks,
            }
        }
        _ => OfficePreviewResult::Error {
            ok: false,
            error: format!("暂不支持的 Office 格式：.{low}"),
        },
    }
}

pub fn extract_office_text(bytes: &[u8], ext: &str) -> Result<String, String> {
    match preview_office_bytes(bytes, ext) {
        OfficePreviewResult::Error { error, .. } => Err(error),
        OfficePreviewResult::Document { blocks, .. } => {
            let mut lines = Vec::new();
            for block in blocks {
                match block {
                    PreviewBlock::Heading { level, text, .. } => {
                        lines.push(format!("{} {}", "#".repeat(level as usize), text));
                    }
                    PreviewBlock::Paragraph { text, .. } => lines.push(text),
                    PreviewBlock::Table { rows } => {
                        for row in rows {
                            let cells: Vec<&str> = row.iter().map(|c| c.text.as_str()).collect();
                            lines.push(cells.join(" | "));
                        }
                    }
                }
            }
            Ok(lines.join("\n"))
        }
        OfficePreviewResult::Presentation { slides, .. } => {
            let mut lines = Vec::new();
            for slide in slides {
                lines.push(format!("## 第 {} 页 · {}", slide.index, slide.title));
                for block in slide.blocks {
                    if let PreviewBlock::Paragraph { text, .. } = block {
                        lines.push(text);
                    }
                }
            }
            Ok(lines.join("\n"))
        }
        OfficePreviewResult::Spreadsheet { sheets, .. } => {
            let mut lines = Vec::new();
            for sheet in sheets {
                lines.push(format!("## {}", sheet.name));
                for row in sheet.rows {
                    let mut by_col: HashMap<usize, &str> = HashMap::new();
                    let mut max_c = 0;
                    for cell in &row {
                        by_col.insert(cell.col, cell.text.as_str());
                        max_c = max_c.max(cell.col);
                    }
                    let cols: Vec<&str> = (0..=max_c)
                        .map(|c| by_col.get(&c).copied().unwrap_or(""))
                        .collect();
                    lines.push(cols.join("\t"));
                }
            }
            Ok(lines.join("\n"))
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Write;
    use zip::write::SimpleFileOptions;
    use zip::ZipWriter;

    fn make_zip(entries: &[(&str, &str)]) -> Vec<u8> {
        let mut buf = Vec::new();
        {
            let mut zw = ZipWriter::new(Cursor::new(&mut buf));
            let opts = SimpleFileOptions::default();
            for (name, content) in entries {
                zw.start_file(*name, opts).unwrap();
                zw.write_all(content.as_bytes()).unwrap();
            }
            zw.finish().unwrap();
        }
        buf
    }

    #[test]
    fn parses_docx_heading_paragraph_and_table() {
        let bytes = make_zip(&[(
            "word/document.xml",
            r#"<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
              <w:body>
                <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>项目方案</w:t></w:r></w:p>
                <w:p><w:r><w:t>第一段正文</w:t></w:r></w:p>
                <w:tbl><w:tr><w:tc><w:p><w:r><w:t>阶段</w:t></w:r></w:p></w:tc><w:tc><w:p><w:r><w:t>结论</w:t></w:r></w:p></w:tc></w:tr></w:tbl>
              </w:body>
            </w:document>"#,
        )]);
        let text = extract_office_text(&bytes, "docx").unwrap();
        assert!(text.contains("# 项目方案"));
        assert!(text.contains("第一段正文"));
        assert!(text.contains("阶段 | 结论"));
    }

    #[test]
    fn parses_xlsx_shared_strings_and_cells() {
        let bytes = make_zip(&[
            ("xl/workbook.xml", r#"<workbook><sheets><sheet name="预算表"/></sheets></workbook>"#),
            ("xl/sharedStrings.xml", r#"<sst><si><t>项目</t></si><si><t>预算</t></si></sst>"#),
            ("xl/worksheets/sheet1.xml", r#"<worksheet><sheetData><row><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c></row><row><c r="A2" t="inlineStr"><is><t>服务器</t></is></c><c r="B2"><v>5000</v></c></row></sheetData></worksheet>"#),
        ]);
        let text = extract_office_text(&bytes, "xlsx").unwrap();
        assert!(text.contains("## 预算表"));
        assert!(text.contains("项目\t预算"));
        assert!(text.contains("服务器\t5000"));
    }

    #[test]
    fn parses_pptx_slides() {
        let bytes = make_zip(&[(
            "ppt/slides/slide1.xml",
            r#"<p:sld xmlns:p="http://schemas.openxmlformats.org/presentationml/2006/main" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main">
              <p:cSld><p:spTree><p:sp><p:txBody>
                <a:p><a:r><a:t>季度汇报</a:t></a:r></a:p>
                <a:p><a:r><a:t>核心增长 40%</a:t></a:r></a:p>
              </p:txBody></p:sp></p:spTree></p:cSld>
            </p:sld>"#,
        )]);
        let text = extract_office_text(&bytes, "pptx").unwrap();
        assert!(text.contains("季度汇报"));
        assert!(text.contains("核心增长 40%"));
    }
}
