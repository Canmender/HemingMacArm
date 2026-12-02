"""Infohub 的 Qt 样式表：和鸣暖纸朱砂编辑部美学（REQ-026，UPG-INFO-DESIGN-001）。

与 `packages/web/src/index.css`、`packages/setup/renderer/styles.css` 共用同一套语义令牌：
纸底 `subtle`、面板 `surface`、浮层 `panel`、墨 `ink`、弱化 `muted`、发丝线 `line`、朱砂 `seal`。
泛蓝（旧稿 2f6fed）及其蓝色软底已全部下线。

这里是**唯一真源**：`PALETTES` 存亮/暗两套十六进制值，`build_qss(dark)` 与
`html_palette(dark)` 都只从它取色——模板里不写任何裸色值，漏插令牌会直接抛错。
`QSS` / `QSS_DARK` 是两个现成字符串，供老代码继续 `from .theme import QSS`。

小字号文字的对比度实测（WCAG 2.1，详见 tests/test_theme.py）：
亮色 brand #a63d2e / panel #fbfaf7 = 6.31:1；sectionTitle #6e695e / paper #f5f2ea = 4.88:1；
暗色 muted #9aa0a8 / subtle #111214 = 6.60:1；暗色 seal #e0785f / surface #16171a = 5.61:1。
"""

from __future__ import annotations

PALETTES: dict[str, dict[str, str]] = {
    "light": {
        # 地面与浮层
        "subtle": "#f5f2ea",
        "surface": "#fbfaf7",
        "panel": "#ffffff",
        # 文字
        "ink": "#1a1a1a",
        "muted": "#6e695e",
        # 线与交互面
        "line": "#e3ded1",
        "line_strong": "#8c8c8c",
        "hover": "#f0ece1",
        "pressed": "#e7e1d3",
        "disabled_bg": "#e3ded1",
        "disabled_ink": "#5a554c",
        # 朱砂与语义色
        "seal": "#a63d2e",
        "seal_hover": "#8d3325",
        "seal_pressed": "#76291e",
        "seal_soft": "#f2ded4",
        "on_seal": "#ffffff",
        "success": "#1d6b3a",
        "warn": "#b45309",
        "danger": "#b42318",
        "success_soft": "#eaf5ee",
        "warn_soft": "#fdf3e3",
        "danger_soft": "#fef3f2",
        "muted_soft": "#f0ece1",
    },
    "dark": {
        "subtle": "#111214",
        "surface": "#16171a",
        "panel": "#1a1b1f",
        "ink": "#f2f4f7",
        "muted": "#9aa0a8",
        "line": "#2f3136",
        "line_strong": "#6b707a",
        "hover": "#232529",
        "pressed": "#2b2e33",
        "disabled_bg": "#232529",
        "disabled_ink": "#6b707a",
        "seal": "#e0785f",
        "seal_hover": "#c9654d",
        "seal_pressed": "#b0533c",
        "seal_soft": "#2a1a16",
        "on_seal": "#111214",
        "success": "#6bd08a",
        "warn": "#f0b24a",
        "danger": "#ff8a80",
        "success_soft": "#132a1c",
        "warn_soft": "#2a2113",
        "danger_soft": "#2a0f0f",
        "muted_soft": "#232529",
    },
}

#: `html_palette()` 一定包含的键——`main_window._render()`、`digest.to_html()` 都按这些名字取色。
HTML_TOKENS = (
    "body_bg",
    "ink",
    "muted",
    "line",
    "panel",
    "subtle",
    "subtle2",
    "seal",
    "link",
    "on_seal",
    "success",
    "warn",
    "danger",
)


def palette(dark: bool = False) -> dict[str, str]:
    """取亮色或暗色令牌表（返回副本，调用方改不到全局）。"""
    return dict(PALETTES["dark" if dark else "light"])


def _fill(template: str, colors: dict[str, str]) -> str:
    """把 `@token` 替换成实际色值；剩一个未替换的令牌就说明模板写漏了，直接报错。"""
    out = template
    # 长键优先：`@success_soft` 必须整体命中，不能被 `@success` 先替换成 `#1d6b3a_soft`
    for key in sorted(colors, key=len, reverse=True):
        out = out.replace("@" + key, colors[key])
    if "@" in out:
        raise ValueError("QSS 模板里存在未定义的 @令牌：" + out[out.index("@") : out.index("@") + 32])
    return out


_QSS_TEMPLATE = """
QMainWindow, QWidget { background: @subtle; color: @ink; }
QFrame#topbar { background: @surface; border-bottom: 1px solid @line; }
QLabel#brand { color: @seal; font-size: 15px; font-weight: 600; }
QLabel#sealStamp { color: @on_seal; background: @seal; border-radius: 6px; font-size: 13px; font-weight: 600; }
QLabel#rowTitle { background: transparent; color: @ink; font-size: 14px; font-weight: 500; }
QLabel#rowSub { background: transparent; color: @muted; font-size: 13px; }
QLabel#rowMeta { background: transparent; color: @muted; font-size: 13px; }
QLabel#rowBadge { border-radius: 6px; padding: 0 8px; font-size: 13px; font-weight: 500; border: 1px solid @line_strong; color: @muted; background: transparent; }
QLabel#rowBadge[tone="seal"] { color: @seal; border-color: @seal; background: @seal_soft; }
QLabel#rowBadge[tone="success"] { color: @success; border-color: @success; background: @success_soft; }
QLabel#rowBadge[tone="muted"] { color: @muted; border-color: @line_strong; background: transparent; }
QLabel#rowHeader { background: transparent; color: @muted; font-size: 13px; font-weight: 500; }
QLabel#sectionTitle { color: @muted; font-size: 13px; font-weight: 500; }
QLabel#convTitle { font-size: 17px; font-weight: 600; color: @ink; }
QLabel#convMeta { color: @muted; font-size: 13px; }
QLineEdit { border: 1px solid @line; border-radius: 7px; padding: 7px 11px; background: @surface; color: @ink; selection-background-color: @seal_soft; selection-color: @ink; }
QLineEdit:focus { border-color: @seal; }
QPushButton { border: 1px solid @line; background: @surface; color: @ink; border-radius: 8px; padding: 0 14px; min-height: 36px; font-size: 13px; font-weight: 500; }
QPushButton:hover { background: @hover; border-color: @line_strong; }
QPushButton:pressed { background: @pressed; }
QPushButton:focus { border: 2px solid @seal; padding: 0 13px; }
QPushButton:disabled { color: @disabled_ink; background: @disabled_bg; border-color: @disabled_bg; }
QPushButton:checked { background: @seal_soft; border-color: @seal; color: @seal; font-weight: 600; }
QPushButton#primary { background: @seal; border: none; color: @on_seal; font-weight: 600; }
QPushButton#primary:hover { background: @seal_hover; }
QPushButton#primary:pressed { background: @seal_pressed; }
QPushButton#primary:focus { border: 2px solid @ink; padding: 0 13px; }
QPushButton#primary:disabled { background: @disabled_bg; color: @disabled_ink; }
#segmentBar { background: @subtle; border-radius: 8px; }
#segmentBar QPushButton { background: transparent; border: none; border-radius: 6px; padding: 0 12px; min-height: 28px; font-size: 13px; font-weight: 500; color: @muted; }
#segmentBar QPushButton:hover { background: @hover; color: @ink; }
#segmentBar QPushButton:pressed { background: @pressed; }
#segmentBar QPushButton:checked { background: @surface; color: @ink; font-weight: 500; }
#segmentBar QPushButton:focus { border: 1px solid @seal; padding: 0 11px; }
QToolButton { border: 1px solid @line; background: @surface; color: @ink; border-radius: 8px; padding: 0 12px; min-height: 36px; font-size: 13px; font-weight: 500; }
QToolButton:hover { background: @hover; border-color: @line_strong; }
QToolButton:pressed { background: @pressed; }
QToolButton:focus { border: 2px solid @seal; padding: 0 11px; }
QToolButton::menu-indicator { image: none; width: 0; height: 0; }
QMenu { background: @panel; color: @ink; border: 1px solid @line; border-radius: 8px; padding: 4px; }
QMenu::item { min-height: 30px; padding: 4px 18px 4px 12px; border-radius: 6px; }
QMenu::item:selected { background: @seal_soft; color: @seal; }
QComboBox { border: 1px solid @line; border-radius: 8px; padding: 6px 32px 6px 10px; background: @surface; color: @ink; min-width: 90px; min-height: 36px; }
QComboBox:hover { border-color: @line_strong; }
QComboBox:focus { border: 2px solid @seal; padding: 5px 31px 5px 9px; }
QComboBox::drop-down { border: none; width: 26px; }
QComboBox::down-arrow { image: none; width: 0; height: 0; }
QComboBox QAbstractItemView { background: @panel; color: @ink; border: 1px solid @line; border-radius: 8px; padding: 4px; outline: none; selection-background-color: @seal_soft; selection-color: @seal; }
QComboBox QAbstractItemView::item { min-height: 30px; padding: 4px 8px; }
QListWidget { border: none; background: @surface; color: @ink; outline: none; }
QListWidget::item { border-bottom: 1px solid @line; }
QListWidget::item:selected { background: @seal_soft; color: @ink; }
QListWidget::item:hover { background: @hover; }
QTextBrowser { border: none; background: @surface; color: @ink; }
QStatusBar { background: @surface; border-top: 1px solid @line; }
QStatusBar QLabel { color: @muted; font-size: 13px; }
QProgressBar { border: none; background: @line; border-radius: 2px; max-height: 3px; min-height: 3px; }
QProgressBar::chunk { background: @seal; border-radius: 2px; }

/* 语义结果胶囊：背景是软底，文字是正色；内容与色调由 motion.ResultPill 驱动 */
QLabel#resultPill { border: none; border-radius: 6px; padding: 2px 8px; font-size: 13px; }
QLabel#resultPill[tone="success"] { color: @success; background: @success_soft; }
QLabel#resultPill[tone="warn"] { color: @warn; background: @warn_soft; }
QLabel#resultPill[tone="danger"] { color: @danger; background: @danger_soft; }
QLabel#resultPill[tone="seal"] { color: @seal; background: @seal_soft; }
QLabel#resultPill[tone="muted"] { color: @muted; background: @muted_soft; }

/* 后台任务在跑的按钮：文字降一档、底色降一档，避免「禁用」看着像坏掉 */
QPushButton[busy="true"] { color: @muted; background: @subtle; border-color: @line; }
QScrollBar:vertical { background: transparent; width: 10px; margin: 0; }
QScrollBar::handle:vertical { background: @line_strong; border-radius: 5px; min-height: 30px; }
QScrollBar::handle:vertical:hover { background: @seal; }
QScrollBar::add-line:vertical, QScrollBar::sub-line:vertical { height: 0; }
QScrollBar::add-page:vertical, QScrollBar::sub-page:vertical { background: transparent; }
QSpinBox, QTimeEdit { border: 1px solid @line; border-radius: 8px; padding: 5px 28px 5px 8px; background: @surface; color: @ink; min-height: 36px; }
QSpinBox:hover, QTimeEdit:hover { border-color: @line_strong; }
QSpinBox:focus, QTimeEdit:focus { border: 2px solid @seal; padding: 4px 27px 4px 7px; }
QSpinBox::up-button, QTimeEdit::up-button { subcontrol-origin: border; subcontrol-position: top right; width: 24px; border: none; background: transparent; }
QSpinBox::down-button, QTimeEdit::down-button { subcontrol-origin: border; subcontrol-position: bottom right; width: 24px; border: none; background: transparent; }
QSpinBox::up-arrow, QTimeEdit::up-arrow, QSpinBox::down-arrow, QTimeEdit::down-arrow { image: none; width: 0; height: 0; }
QCheckBox { spacing: 8px; color: @ink; min-height: 26px; }
QCheckBox::indicator { width: 18px; height: 18px; border-radius: 5px; border: 1px solid @line_strong; background: @panel; }
QCheckBox::indicator:hover { border-color: @seal; }
QCheckBox::indicator:checked { background: @seal; border: 1px solid @seal; }
QCheckBox::indicator:disabled { background: @disabled_bg; border-color: @line; }
QLabel#hint { color: @muted; font-size: 13px; }
QTabWidget::pane { border: none; top: 0; }
QTabWidget::tab-bar { alignment: left; }
QTabBar { background: @subtle; border-radius: 8px; }
QTabBar::tab { background: transparent; color: @muted; padding: 7px 16px; margin: 2px; border: none; border-radius: 6px; font-size: 13px; min-height: 22px; }
QTabBar::tab:hover { color: @ink; }
QTabBar::tab:selected { background: @surface; color: @ink; font-weight: 500; }
QGroupBox { border: none; border-top: 1px solid @line; border-radius: 0; margin-top: 12px; padding: 10px 0 4px 0; color: @ink; }
QGroupBox::title { subcontrol-origin: margin; left: 0; padding: 0 6px 0 0; color: @muted; font-size: 13px; font-weight: 500; }
"""


def build_qss(dark: bool = False) -> str:
    """按亮/暗两套令牌生成 QSS。所有色值都来自 `PALETTES`，模板里没有裸色。"""
    return _fill(_QSS_TEMPLATE, palette(dark))


#: 亮色 QSS（老代码兼容入口）
QSS = build_qss(False)
#: 暗色 QSS
QSS_DARK = build_qss(True)


def html_palette(dark: bool = False) -> dict[str, str]:
    """`QTextBrowser` / digest HTML 用的调色板，键名见 `HTML_TOKENS`。"""
    colors = palette(dark)
    return {
        "body_bg": colors["surface"],
        "ink": colors["ink"],
        "muted": colors["muted"],
        "line": colors["line"],
        "panel": colors["panel"],
        "subtle": colors["subtle"],
        "subtle2": colors["hover"],
        "seal": colors["seal"],
        "link": colors["seal"],
        "on_seal": colors["on_seal"],
        "success": colors["success"],
        "warn": colors["warn"],
        "danger": colors["danger"],
    }


def _windows_prefers_dark() -> bool:
    """读 Windows「应用模式」：AppsUseLightTheme == 0 即系统偏好暗色。"""
    try:
        import winreg

        with winreg.OpenKey(
            winreg.HKEY_CURRENT_USER,
            r"Software\Microsoft\Windows\CurrentVersion\Themes\Personalize",
        ) as key:
            value, _ = winreg.QueryValueEx(key, "AppsUseLightTheme")
        return int(value) == 0
    except (OSError, ImportError, ValueError):
        return False


def system_prefers_dark() -> bool:
    """系统是否偏好暗色：优先问 Qt（能感知运行期切换），拿不到再读注册表。"""
    try:
        from PySide6.QtCore import Qt
        from PySide6.QtGui import QGuiApplication

        app = QGuiApplication.instance()
        if app is not None:
            scheme = app.styleHints().colorScheme()
            if scheme == Qt.ColorScheme.Dark:
                return True
            if scheme == Qt.ColorScheme.Light:
                return False
    except (ImportError, AttributeError, RuntimeError):
        pass
    return _windows_prefers_dark()
