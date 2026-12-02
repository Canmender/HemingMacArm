"""信息中枢的选择类控件：下拉箭头、勾选框对勾、数值框上下箭头。

Qt 样式表本身没有 `image:` 资源之外的画图能力（也没有 `transition`），所以这些
细分标记一律用 `QPainter` 现画：不引入二进制资源、不依赖 SVG 插件、亮暗两套只改
一个取色函数。所有颜色取自 `theme.py` 的调色板，与主 Web 的
`.ui-select` / `.ui-check` 保持同一套纸墨语言。
"""

from __future__ import annotations

from PySide6.QtCore import QPointF, QRectF, Qt
from PySide6.QtGui import QColor, QPainter, QPainterPath, QPen
from PySide6.QtWidgets import (
    QCheckBox,
    QComboBox,
    QPushButton,
    QSpinBox,
    QStyle,
    QStyleOptionButton,
    QTimeEdit,
    QToolButton,
)

from .theme import html_palette, system_prefers_dark

#: 下拉框与数值框的最小高度，与主 Web 的 36px 控件对齐
CONTROL_MIN_HEIGHT = 36
#: 勾选框指示器边长
CHECK_INDICATOR = 18
#: 朱砂勾线的宽度
CHECK_STROKE = 1.8
#: 箭头线宽
CHEVRON_STROKE = 1.5


def _tokens() -> dict[str, str]:
    return html_palette(system_prefers_dark())


def _chevron(painter: QPainter, center: QPointF, half: float, color: QColor, up: bool = False) -> None:
    """画一个 1.5px 的 V 形箭头（`up=False` 向下）。"""
    pen = QPen(color, CHEVRON_STROKE)
    pen.setCapStyle(Qt.RoundCap)
    pen.setJoinStyle(Qt.RoundJoin)
    painter.setPen(pen)
    dy = -1.0 if up else 1.0
    path = QPainterPath()
    path.moveTo(center.x() - half, center.y() - half * 0.55 * dy)
    path.lineTo(center.x(), center.y() + half * 0.55 * dy)
    path.lineTo(center.x() + half, center.y() - half * 0.55 * dy)
    painter.drawPath(path)


class ChevronComboBox(QComboBox):
    """下拉框：原生箭头来自 Win32 主题、在高 DPI 下发虚，这里改成自绘。"""

    def __init__(self, parent=None):
        super().__init__(parent)
        self.setMinimumHeight(CONTROL_MIN_HEIGHT)
        self._arrow_color = QColor(_tokens()["muted"])
        self._arrow_color_hover = QColor(_tokens()["ink"])

    def paintEvent(self, event):  # noqa: N802 (Qt 命名)
        super().paintEvent(event)
        painter = QPainter(self)
        painter.setRenderHint(QPainter.Antialiasing, True)
        color = self._arrow_color_hover if self.underMouse() else self._arrow_color
        _chevron(painter, QPointF(self.width() - 15.0, self.height() / 2.0), 4.0, color)
        painter.end()


class SealCheckBox(QCheckBox):
    """勾选框：指示器方形圆角由 QSS 画，朱砂对勾叠在上层现画。"""

    def __init__(self, text: str = "", parent=None):
        super().__init__(text, parent)
        self.setMinimumHeight(26)
        self._check_color = QColor(_tokens()["on_seal"])

    def paintEvent(self, event):  # noqa: N802 (Qt 命名)
        super().paintEvent(event)
        if not self.isChecked() or self.checkState() == Qt.PartiallyChecked:
            return
        option = QStyleOptionButton()
        self.initStyleOption(option)
        rect = self.style().subElementRect(QStyle.SE_CheckBoxIndicator, option, self)
        if rect.width() < 8:
            return
        painter = QPainter(self)
        painter.setRenderHint(QPainter.Antialiasing, True)
        pen = QPen(self._check_color, CHECK_STROKE)
        pen.setCapStyle(Qt.RoundCap)
        pen.setJoinStyle(Qt.RoundJoin)
        painter.setPen(pen)
        box = QRectF(rect).adjusted(4.2, 4.2, -4.2, -4.2)
        path = QPainterPath(QPointF(box.left(), box.center().y() + box.height() * 0.02))
        path.lineTo(box.left() + box.width() * 0.34, box.bottom() - box.height() * 0.10)
        path.lineTo(box.right(), box.top() + box.height() * 0.10)
        painter.drawPath(path)
        painter.end()


class _ChevronSpinMixin:
    """给 QSpinBox / QTimeEdit 的右侧按钮区画一对上下箭头。"""

    def _spin_arrow_colors(self) -> tuple[QColor, QColor]:
        tokens = _tokens()
        return QColor(tokens["muted"]), QColor(tokens["ink"])

    def paintEvent(self, event):  # noqa: N802 (Qt 命名)
        super().paintEvent(event)
        muted, ink = self._spin_arrow_colors()
        color = ink if self.underMouse() else muted
        painter = QPainter(self)
        painter.setRenderHint(QPainter.Antialiasing, True)
        x = self.width() - 13.0
        half_h = self.height() / 2.0
        _chevron(painter, QPointF(x, half_h * 0.56), 3.4, color, up=True)
        _chevron(painter, QPointF(x, half_h * 1.44), 3.4, color, up=False)
        painter.end()


class SmoothSpinBox(_ChevronSpinMixin, QSpinBox):
    def __init__(self, parent=None):
        super().__init__(parent)
        self.setMinimumHeight(CONTROL_MIN_HEIGHT)


class SmoothTimeEdit(_ChevronSpinMixin, QTimeEdit):
    def __init__(self, parent=None):
        super().__init__(parent)
        self.setMinimumHeight(CONTROL_MIN_HEIGHT)


def pressable(button):
    """把按钮标成「可点」：手型光标 + 最小高度。

    Qt 默认按钮悬停时是箭头光标，而 Web 侧所有按钮都是 `cursor: pointer`；
    这里统一补上，避免同一套界面里光标语言不一致。
    """
    button.setCursor(Qt.PointingHandCursor)
    if isinstance(button, QPushButton) and button.minimumHeight() <= 0:
        button.setMinimumHeight(CONTROL_MIN_HEIGHT)
    return button


class ChevronMenuButton(QToolButton):
    """带自绘 V 形箭头的菜单按钮（样式表里 `::menu-indicator` 已清空）。

    QToolButton 的 Qt 默认菜单指示器是系统小三角，在高 DPI 下发虚；这里关掉它
    再自己画一个 1.5px 的 V，和下拉框保持同一套线条。
    """

    def __init__(self, text: str = "", parent=None):
        super().__init__(parent)
        self.setText(text)
        self.setPopupMode(QToolButton.InstantPopup)
        self.setMinimumHeight(CONTROL_MIN_HEIGHT)
        self.setCursor(Qt.PointingHandCursor)

    def paintEvent(self, event):  # noqa: N802 (Qt 命名)
        super().paintEvent(event)
        tokens = _tokens()
        color = QColor(tokens["ink"] if self.underMouse() else tokens["muted"])
        painter = QPainter(self)
        painter.setRenderHint(QPainter.Antialiasing, True)
        _chevron(painter, QPointF(self.width() - 15.0, self.height() / 2.0), 4.0, color)
        painter.end()
