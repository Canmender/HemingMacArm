"""REQ-026 / UPG-INFO-DESIGN-001：信息中枢 QSS 的编辑部配色、双主题与对比度守卫。"""

from __future__ import annotations

import re

from infohub.ui.theme import (
    HTML_TOKENS,
    PALETTES,
    QSS,
    QSS_DARK,
    _QSS_TEMPLATE,
    build_qss,
    html_palette,
    palette,
    system_prefers_dark,
)


def _luminance(color: str) -> float:
    channels = []
    for i in (1, 3, 5):
        value = int(color[i : i + 2], 16) / 255
        channels.append(value / 12.92 if value <= 0.03928 else ((value + 0.055) / 1.055) ** 2.4)
    return 0.2126 * channels[0] + 0.7152 * channels[1] + 0.0722 * channels[2]


def _contrast(fg: str, bg: str) -> float:
    a, b = _luminance(fg), _luminance(bg)
    if a < b:
        a, b = b, a
    return (a + 0.05) / (b + 0.05)


def test_no_generic_blue_and_editorial_tokens_present():
    # 旧 #2f6fed / 蓝软底 #eaf1ff / hover #2560d4 / disabled #a9c0f5 一处都不能留
    for blue in ("#2f6fed", "#eaf1ff", "#2560d4", "#a9c0f5"):
        assert blue not in QSS
        assert blue not in QSS_DARK
    for token in ("#f5f2ea", "#fbfaf7", "#e3ded1", "#a63d2e", "#1a1a1a"):
        assert token in QSS
    for token in ("#111214", "#16171a", "#1a1b1f", "#f2f4f7", "#e0785f"):
        assert token in QSS_DARK
    assert "QLabel#brand" in QSS
    assert "QPushButton#primary" in QSS


def test_light_small_text_contrast_is_at_least_4_5():
    pairs = (
        ("#a63d2e", "#fbfaf7"),  # brand / topbar
        ("#a63d2e", "#f5f2ea"),  # QTabBar::tab:selected / paper
        ("#6e695e", "#f5f2ea"),  # sectionTitle / hint / paper
        ("#6e695e", "#fbfaf7"),  # statusbar / panel
        ("#6e695e", "#f0ece1"),  # muted / button hover
        ("#a63d2e", "#f2ded4"),  # checked / seal soft
        ("#ffffff", "#a63d2e"),  # primary button
        ("#ffffff", "#8d3325"),  # primary hover
        ("#ffffff", "#76291e"),  # primary pressed
        ("#5a554c", "#e3ded1"),  # disabled primary
        ("#1a1a1a", "#fbfaf7"),  # body ink / panel
    )
    for fg, bg in pairs:
        assert _contrast(fg, bg) >= 4.5, f"{fg} on {bg} = {_contrast(fg, bg):.2f}:1"


def test_dark_small_text_contrast_is_at_least_4_5():
    pairs = (
        ("#f2f4f7", "#16171a"),  # ink / surface
        ("#f2f4f7", "#111214"),  # ink / subtle
        ("#9aa0a8", "#111214"),  # muted / subtle
        ("#9aa0a8", "#16171a"),  # muted / surface
        ("#9aa0a8", "#1a1b1f"),  # muted / panel
        ("#e0785f", "#16171a"),  # seal / surface
        ("#e0785f", "#111214"),  # seal / subtle
        ("#111214", "#e0785f"),  # on_seal / primary
        ("#111214", "#c9654d"),  # on_seal / primary hover
        ("#6b707a", "#232529"),  # disabled ink / disabled bg（禁用态不参与 4.5 门槛，仅记录）
    )
    for fg, bg in pairs:
        ratio = _contrast(fg, bg)
        if fg == "#6b707a":
            assert ratio >= 3.0, f"{fg} on {bg} = {ratio:.2f}:1"
        else:
            assert ratio >= 4.5, f"{fg} on {bg} = {ratio:.2f}:1"


def test_qss_is_generated_from_palettes():
    assert build_qss(False) == QSS
    assert build_qss(True) == QSS_DARK
    assert QSS != QSS_DARK
    # 模板里不允许出现裸色值——所有颜色都必须走 @令牌
    assert re.search(r"#[0-9a-fA-F]{3,8}\b", _QSS_TEMPLATE) is None
    assert "@" not in QSS and "@" not in QSS_DARK
    # 亮暗两套必须是同一批选择器，只是取值不同
    light = re.findall(r"^([A-Za-z][^{]*)\{", QSS, flags=re.M)
    dark = re.findall(r"^([A-Za-z][^{]*)\{", QSS_DARK, flags=re.M)
    assert light == dark and len(light) >= 30


def test_palette_and_html_tokens_are_complete():
    for mode in ("light", "dark"):
        colors = PALETTES[mode]
        for key, value in colors.items():
            assert re.fullmatch(r"#[0-9a-f]{6}", value), f"{mode}.{key} = {value}"
        assert palette(mode == "dark") == colors
    for dark in (False, True):
        html = html_palette(dark)
        assert tuple(html) == HTML_TOKENS
        assert html["link"] == html["seal"]
        for value in html.values():
            assert re.fullmatch(r"#[0-9a-f]{6}", value)


def test_system_prefers_dark_is_boolean_and_does_not_raise_without_app():
    assert isinstance(system_prefers_dark(), bool)


def test_label_rules_use_13px_floor_and_a_brand_seal():
    """UPG-INFO-BADGE-001：11px 元信息标签全部抬到 13px 地板，品牌旁有朱砂茶标。"""
    for qss in (QSS, QSS_DARK):
        assert "font-size: 11px" not in qss
        for selector in ("QLabel#sectionTitle", "QLabel#convMeta", "QStatusBar QLabel", "QLabel#hint"):
            rule = next(line for line in qss.splitlines() if line.startswith(selector + " {"))
            assert "font-size: 13px" in rule, rule
        stamp = next(line for line in qss.splitlines() if line.startswith("QLabel#sealStamp {"))
        assert "border-radius: 6px" in stamp and "font-size: 13px" in stamp, stamp
    # 茶标是朱砂底 + 纸色字（亮）与暗朱砂底 + 深色字（暗）
    assert "QLabel#sealStamp { color: #ffffff; background: #a63d2e;" in QSS
    assert "QLabel#sealStamp { color: #111214; background: #e0785f;" in QSS_DARK


def test_semantic_soft_surfaces_keep_badge_text_readable():
    """徽标用语义软底：亮暗两套都得有，且正文色压在软底上仍 ≥ 4.5:1。"""
    pairs = {
        False: (
            ("#a63d2e", "#f2ded4"),
            ("#1d6b3a", "#eaf5ee"),
            ("#b45309", "#fdf3e3"),
            ("#b42318", "#fef3f2"),
            ("#6e695e", "#f0ece1"),
        ),
        True: (
            ("#e0785f", "#2a1a16"),
            ("#6bd08a", "#132a1c"),
            ("#f0b24a", "#2a2113"),
            ("#ff8a80", "#2a0f0f"),
            ("#9aa0a8", "#232529"),
        ),
    }
    for dark, rows in pairs.items():
        colors = palette(dark)
        for key in ("seal_soft", "success_soft", "warn_soft", "danger_soft", "muted_soft"):
            assert re.fullmatch(r"#[0-9a-f]{6}", colors[key]), (dark, key)
        for fg, bg in rows:
            assert _contrast(fg, bg) >= 4.5, f"{fg} on {bg} = {_contrast(fg, bg):.2f}:1"


def test_motion_primitives_are_styled_and_tokens_fill_in_longest_first():
    """UPG-INFO-MOTION-001：3px 发丝线进度条、语义结果胶囊、忙碌按钮。

    顺带守住 `_fill` 的前缀坑：`@success_soft` 必须整体命中，
    不能被 `@success` 先替换成 `#1d6b3a_soft`。
    """
    for qss in (QSS, QSS_DARK):
        bar = next(line for line in qss.splitlines() if line.startswith("QProgressBar {"))
        assert "max-height: 3px" in bar and "min-height: 3px" in bar, bar
        assert "QLabel#resultPill {" in qss
        for tone in ("success", "warn", "danger", "seal", "muted"):
            assert f'QLabel#resultPill[tone="{tone}"]' in qss
        assert 'QPushButton[busy="true"]' in qss
    assert "_soft" not in QSS and "_soft" not in QSS_DARK
    assert "color: #1d6b3a; background: #eaf5ee;" in QSS
    assert "color: #6bd08a; background: #132a1c;" in QSS_DARK

def test_selects_checkboxes_and_tabs_use_editorial_styles():
    """UPG-INFO-SELECT-001：下拉 / 勾选 / 数值 / 页签 / 列表行都走纸墨语言。

    `image: none` 是刻意的：Qt 样式表渲染原生 Windows 箭头时在高 DPI 下发虚，
    箭头一律交给 `controls.py` 用 `QPainter` 现画，QSS 只负责占位与留白。
    """
    for qss in (QSS, QSS_DARK):
        combo = next(line for line in qss.splitlines() if line.startswith("QComboBox {"))
        assert "border-radius: 8px" in combo and "min-height: 36px" in combo, combo
        assert "padding: 6px 32px 6px 10px" in combo, combo
        assert "QComboBox::down-arrow { image: none; width: 0; height: 0; }" in qss
        view = next(
            line for line in qss.splitlines() if line.startswith("QComboBox QAbstractItemView {")
        )
        assert "border-radius: 8px" in view and "selection-color:" in view, view
        assert "QComboBox::drop-down { border: none; width: 26px; }" in qss
        check = next(line for line in qss.splitlines() if line.startswith("QCheckBox::indicator {"))
        assert "width: 18px" in check and "height: 18px" in check, check
        assert "border-radius: 5px" in check, check
        assert "QCheckBox::indicator:checked {" in qss
        spin = next(line for line in qss.splitlines() if line.startswith("QSpinBox, QTimeEdit {"))
        assert "min-height: 36px" in spin and "padding: 5px 28px 5px 8px" in spin, spin
        assert (
            "QSpinBox::up-arrow, QTimeEdit::up-arrow, QSpinBox::down-arrow, "
            "QTimeEdit::down-arrow { image: none; width: 0; height: 0; }"
        ) in qss
        assert "QSpinBox::up-button, QTimeEdit::up-button {" in qss
        # 页签从「下划线条」改成分段胶囊：底色是 --subtle 轨道、选中项抬成 --surface
        assert "QTabBar { background:" in qss and "border-radius: 8px; }" in qss
        assert "QTabBar::tab:selected { background:" in qss and "font-weight: 500; }" in qss
        assert "QTabWidget::pane { border: none; top: 0; }" in qss
        # 列表行不再内联样式：全部走 objectName + tone 属性
        for name in ("rowTitle", "rowSub", "rowMeta", "rowBadge", "rowHeader"):
            assert f"QLabel#{name} " in qss, name
        assert 'QLabel#rowBadge[tone="seal"] {' in qss
        assert 'QLabel#rowBadge[tone="success"] {' in qss

    # 令牌替换后的精确取值：分段胶囊轨道 / 选中抬升 / 徽标语义软底
    assert "QCheckBox::indicator:checked { background: #a63d2e; border: 1px solid #a63d2e; }" in QSS
    assert "QCheckBox::indicator:checked { background: #e0785f; border: 1px solid #e0785f; }" in QSS_DARK
    assert "QTabBar { background: #f5f2ea; border-radius: 8px; }" in QSS
    assert "QTabBar::tab:selected { background: #fbfaf7; color: #1a1a1a; font-weight: 500; }" in QSS
    assert "QTabBar { background: #111214; border-radius: 8px; }" in QSS_DARK
    assert "QTabBar::tab:selected { background: #16171a; color: #f2f4f7; font-weight: 500; }" in QSS_DARK
    assert (
        'QLabel#rowBadge[tone="seal"] { color: #a63d2e; border-color: #a63d2e; '
        "background: #f2ded4; }"
    ) in QSS
    assert (
        'QLabel#rowBadge[tone="success"] { color: #1d6b3a; border-color: #1d6b3a; '
        "background: #eaf5ee; }"
    ) in QSS
    assert (
        'QLabel#rowBadge[tone="seal"] { color: #e0785f; border-color: #e0785f; '
        "background: #2a1a16; }"
    ) in QSS_DARK


def test_buttons_segment_bar_and_menu_use_editorial_styles():
    """UPG-INFO-BUTTON-001：36px 主/次按钮、分段控件、菜单按钮与弹出菜单。

    33px 的旧按钮（`padding: 7px 13px`）在小屏上低于 36px 的可点目标，且没有
    `:focus` 与 `#primary:pressed` 的视觉反馈；这里把几何、焦点环、按压色与
    分段控件的选中态一起钉死，亮暗两套都要对。
    """
    for qss in (QSS, QSS_DARK):
        button = next(line for line in qss.splitlines() if line.startswith("QPushButton {"))
        assert "min-height: 36px" in button, button
        assert "border-radius: 8px" in button, button
        assert "padding: 0 14px" in button, button
        assert "font-size: 13px" in button and "font-weight: 500" in button, button
        assert "QPushButton:focus {" in qss
        assert "QPushButton#primary:pressed {" in qss
        assert "QToolButton {" in qss
        assert next(
            line for line in qss.splitlines() if line.startswith("QToolButton {")
        ).count("min-height: 36px") == 1
        assert "QToolButton::menu-indicator { image: none; width: 0; height: 0; }" in qss
        assert "#segmentBar {" in qss
        assert "#segmentBar QPushButton:checked {" in qss
        assert "QMenu::item:selected {" in qss
    assert "QPushButton:focus { border: 2px solid #a63d2e; padding: 0 13px; }" in QSS
    assert "QPushButton:focus { border: 2px solid #e0785f; padding: 0 13px; }" in QSS_DARK
    assert "QPushButton#primary:pressed { background: #76291e; }" in QSS
    assert "QPushButton#primary:pressed { background: #b0533c; }" in QSS_DARK
    assert "#segmentBar { background: #f5f2ea; border-radius: 8px; }" in QSS
    assert "#segmentBar { background: #111214; border-radius: 8px; }" in QSS_DARK
