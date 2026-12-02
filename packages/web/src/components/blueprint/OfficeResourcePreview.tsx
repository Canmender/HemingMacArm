import { useEffect, useMemo, useState, type ReactNode, type WheelEvent } from "react";
import type {
  OfficePreviewBlock,
  OfficePreviewCell,
  OfficePreviewResult,
  OfficePreviewRun,
  OfficePreviewSheet,
  OfficeSlideElement,
} from "../../lib/docs/officePreview.js";

function stopCanvasWheel(event: WheelEvent<HTMLElement>): void {
  // 画布缩放监听在 desk 上；资料卡内部滚轮只滚预览，不能让整张画桌跟着缩放。
  event.stopPropagation();
}

function runs(block: { text: string; runs: OfficePreviewRun[] }): ReactNode {
  const source = block.runs.length > 0 ? block.runs : [{ text: block.text }];
  return source.map((run, index) => (
    <span
      key={`${index}-${run.text.slice(0, 8)}`}
      style={{
        fontWeight: run.bold ? 700 : undefined,
        fontStyle: run.italic ? "italic" : undefined,
        textDecoration: [run.underline ? "underline" : "", run.strike ? "line-through" : ""].filter(Boolean).join(" ") || undefined,
        color: run.color,
        backgroundColor: run.backgroundColor,
        fontFamily: run.font ? `"${run.font}", var(--v2-font-sans)` : undefined,
        fontSize: run.size,
        verticalAlign: run.subscript ? "sub" : run.superscript ? "super" : undefined,
      }}
    >
      {run.text}
    </span>
  ));
}

function PreviewTable({ rows }: { rows: OfficePreviewCell[][] }) {
  const columns = Math.max(1, ...rows.map((row) => Math.max(0, ...row.map((cell) => cell.col + (cell.colSpan ?? 1)))));
  return (
    <div className="bp-office-table-wrap" onWheel={stopCanvasWheel}>
      <table className="bp-office-table">
        <tbody>
          {rows.map((row, rowIndex) => {
            const cells: ReactNode[] = [];
            let cursor = 0;
            for (const cell of row) {
              while (cursor < cell.col) {
                cells.push(<td key={`blank-${rowIndex}-${cursor}`} className="is-blank" />);
                cursor += 1;
              }
              const colSpan = Math.max(1, cell.colSpan ?? 1);
              cells.push(
                <td
                  key={`cell-${rowIndex}-${cell.col}`}
                  rowSpan={cell.rowSpan}
                  colSpan={colSpan}
                  title={cell.text}
                  className={rowIndex === 0 ? "is-header" : undefined}
                  style={{
                    textAlign: cell.align,
                    background: cell.background,
                  }}
                >
                  {cell.runs?.length ? runs({ text: cell.text, runs: cell.runs }) : cell.text}
                </td>,
              );
              cursor = cell.col + colSpan;
            }
            while (cursor < columns) {
              cells.push(<td key={`tail-${rowIndex}-${cursor}`} className="is-blank" />);
              cursor += 1;
            }
            return <tr key={`row-${rowIndex}`}>{cells}</tr>;
          })}
        </tbody>
      </table>
    </div>
  );
}

function PreviewBlock({ block, index }: { block: OfficePreviewBlock; index: number }) {
  switch (block.type) {
    case "heading": {
      const level = Math.min(6, Math.max(1, block.level));
      return (
        <div className={`bp-office-heading bp-office-heading--${level}`} key={`heading-${index}`} style={{ textAlign: block.align, marginTop: block.spaceBefore !== undefined ? `${block.spaceBefore}pt` : undefined, marginBottom: block.spaceAfter !== undefined ? `${block.spaceAfter}pt` : undefined }}>
          {runs(block)}
        </div>
      );
    }
    case "paragraph": {
      const listStyle = /list\s*(bullet|number)/i.test(block.style ?? "");
      if (listStyle) {
        const ordered = /number/i.test(block.style ?? "");
        return (
          <div className="bp-office-list-paragraph" key={`paragraph-${index}`} style={{ textAlign: block.align, marginTop: block.spaceBefore !== undefined ? `${block.spaceBefore}pt` : undefined, marginBottom: block.spaceAfter !== undefined ? `${block.spaceAfter}pt` : undefined }}>
            <span className="bp-office-list-marker" aria-hidden="true">{ordered ? "1." : "•"}</span>
            <p>{runs(block)}</p>
          </div>
        );
      }
      return <p key={`paragraph-${index}`} style={{ textAlign: block.align, marginTop: block.spaceBefore !== undefined ? `${block.spaceBefore}pt` : undefined, marginBottom: block.spaceAfter !== undefined ? `${block.spaceAfter}pt` : undefined }}>{runs(block)}</p>;
    }
    case "list": {
      const Tag = block.ordered ? "ol" : "ul";
      return <Tag key={`list-${index}`} style={{ textAlign: block.align }}>{block.items.map((item, itemIndex) => <li key={`${itemIndex}-${item.slice(0, 8)}`}>{block.itemRuns?.[itemIndex] ? block.itemRuns[itemIndex].map((run, runIndex) => <span key={`${runIndex}-${run.text.slice(0, 8)}`} style={{ fontWeight: run.bold ? 700 : undefined, fontStyle: run.italic ? "italic" : undefined, textDecoration: [run.underline ? "underline" : "", run.strike ? "line-through" : ""].filter(Boolean).join(" ") || undefined, color: run.color, backgroundColor: run.backgroundColor, fontFamily: run.font ? `"${run.font}", var(--v2-font-sans)` : undefined, fontSize: run.size }}>{run.text}</span>) : item}</li>)}</Tag>;
    }
    case "table":
      return (
        <PreviewTable
          key={`table-${index}`}
          rows={block.rows.map((cells, row) => cells.map((cell, col) => ({
            ...cell,
            row: cell.row ?? row,
            col: cell.col ?? block.rows.slice(0, row).reduce((sum, previous) => sum + previous.length, 0) + col,
          })))}
        />
      );
    case "code":
      return <pre key={`code-${index}`}>{block.text}</pre>;
    case "image":
      return block.src ? <img key={`image-${index}`} className="bp-office-document-image" src={block.src} alt={block.alt} draggable={false} /> : <div key={`image-${index}`} className="bp-office-figure" aria-label={block.alt}>图片</div>;
    case "break":
      return <hr key={`break-${index}`} />;
  }
}

function SpreadsheetPreview({ sheet }: { sheet: OfficePreviewSheet }) {
  return (
    <div className="bp-office-sheet">
      <div className="bp-office-sheet-meta">
        <span>{sheet.rows.length} 行 · {sheet.columns} 列</span>
        {sheet.truncated ? <em>内容较长，已显示前 {sheet.rows.length} 行</em> : null}
      </div>
      <PreviewTable rows={sheet.rows} />
    </div>
  );
}

function DocumentPreview({ blocks }: { blocks: OfficePreviewBlock[] }) {
  return <article className="bp-office-document">{blocks.map((block, index) => <PreviewBlock key={`${block.type}-${index}`} block={block} index={index} />)}</article>;
}

function SlideElementView({ element, slideWidth, slideHeight }: { element: OfficeSlideElement; slideWidth: number; slideHeight: number }) {
  const style = {
    left: `${(element.x / slideWidth) * 100}%`,
    top: `${(element.y / slideHeight) * 100}%`,
    width: `${(element.width / slideWidth) * 100}%`,
    height: `${(element.height / slideHeight) * 100}%`,
    transform: element.rotation ? `rotate(${element.rotation}deg)` : undefined,
  } as React.CSSProperties;
  if (element.type === "shape") {
    return <span className={`bp-office-slide-shape bp-office-slide-shape--${element.geometry ?? "rect"}`} style={{ ...style, background: element.fill, borderColor: element.stroke, borderWidth: element.strokeWidth ? `${Math.max(1, element.strokeWidth / 3)}px` : undefined }} />;
  }
  if (element.type === "image") {
    return <img className="bp-office-slide-image" style={style} src={element.src} alt={element.alt} draggable={false} />;
  }
  if (element.type === "table") {
    return <div className="bp-office-slide-table" style={style}><PreviewTable rows={element.rows.map((cells, row) => cells.map((cell, col) => ({ ...cell, row, col })))} /></div>;
  }
  const fontSize = element.fontSize ? `${(element.fontSize / slideWidth) * 100}cqw` : "1.25cqw";
  return (
    <div className="bp-office-slide-text" style={{ ...style, justifyContent: element.valign === "middle" ? "center" : element.valign === "bottom" ? "flex-end" : "flex-start", textAlign: element.align, color: element.color, fontWeight: element.bold ? 700 : undefined, fontSize }}>
      {element.lines.map((line, lineIndex) => <p key={`line-${lineIndex}`}>{line.map((run, runIndex) => (
        <span key={`run-${runIndex}`} style={{ fontWeight: run.bold ? 700 : undefined, fontStyle: run.italic ? "italic" : undefined, textDecoration: [run.underline ? "underline" : "", run.strike ? "line-through" : ""].filter(Boolean).join(" ") || undefined, color: run.color }}>{run.text}</span>
      ))}</p>)}
    </div>
  );
}

function PresentationPreview({ slides }: { slides: Extract<OfficePreviewResult, { kind: "presentation" }>["slides"] }) {
  const [index, setIndex] = useState(0);
  useEffect(() => setIndex(0), [slides]);
  const safeIndex = Math.min(index, Math.max(0, slides.length - 1));
  const slide = slides[safeIndex];
  if (!slide) return <p className="bp-resource-preview-state">这个演示文稿没有页面。</p>;
  return (
    <div className="bp-office-presentation" onWheel={stopCanvasWheel}>
      <div className="bp-office-slide-tools">
        <button type="button" aria-label="上一页" title="上一页" disabled={safeIndex === 0} onClick={() => setIndex((value) => Math.max(0, value - 1))}>上一页</button>
        <span>第 {safeIndex + 1} / {slides.length} 页</span>
        <button type="button" aria-label="下一页" title="下一页" disabled={safeIndex >= slides.length - 1} onClick={() => setIndex((value) => Math.min(slides.length - 1, value + 1))}>下一页</button>
      </div>
      <div className="bp-office-slide bp-office-slide--visual" style={{ aspectRatio: `${slide.width} / ${slide.height}`, background: slide.background ?? "#fff" }} aria-label={`第 ${safeIndex + 1} 页幻灯片画面`}>
        {slide.elements.map((element, elementIndex) => <SlideElementView key={`${element.type}-${elementIndex}`} element={element} slideWidth={slide.width} slideHeight={slide.height} />)}
      </div>
    </div>
  );
}

export function OfficeResourcePreview({ preview, fileName }: { preview: OfficePreviewResult; fileName: string }) {
  const [sheetIndex, setSheetIndex] = useState(0);
  const sheets = preview.ok && preview.kind === "spreadsheet" ? preview.sheets : [];
  useEffect(() => setSheetIndex(0), [fileName]);
  const currentSheet = useMemo(() => sheets[Math.min(sheetIndex, Math.max(0, sheets.length - 1))], [sheetIndex, sheets]);
  if (!preview.ok) return <p className="bp-resource-preview-state" role="status">{preview.error}</p>;
  if (preview.kind === "spreadsheet") {
    return (
      <div className="bp-office-preview" onWheel={stopCanvasWheel}>
        {sheets.length > 1 ? (
          <div className="bp-office-sheet-tabs" role="tablist" aria-label="工作表">
            {sheets.map((sheet, index) => (
              <button
                key={`${sheet.name}-${index}`}
                type="button"
                role="tab"
                aria-selected={index === sheetIndex}
                onClick={() => setSheetIndex(index)}
              >
                {sheet.name}
              </button>
            ))}
          </div>
        ) : null}
        {currentSheet ? <SpreadsheetPreview sheet={currentSheet} /> : null}
      </div>
    );
  }
  if (preview.kind === "presentation") {
    return <div className="bp-office-preview" onWheel={stopCanvasWheel}><PresentationPreview slides={preview.slides} /></div>;
  }
  return <div className="bp-office-preview" onWheel={stopCanvasWheel}><DocumentPreview blocks={preview.blocks} /></div>;
}
