"""信息中枢的动效基元：旋转徽章、平滑进度条、语义结果胶囊、减少动效探测。

与主 Web 的 `.ui-spin` / `.ui-diff__apply.is-wait` 同一套语言：700ms 匀速弧、
240ms `OutCubic` 数值插值。系统关掉「动画效果」
（`SystemParametersInfo(SPI_GETCLIENTAREAANIMATION) == False`）时，
旋转徽章定格成静态圆环、进度条直接落值——不做「看起来在动但没前进」的假动画。
"""

from __future__ import annotations

import ctypes
import sys

from PySide6.QtCore import QEasingCurve, QPropertyAnimation, QRectF, QTimer, Qt
from PySide6.QtGui import QColor, QPainter, QPen
from PySide6.QtWidgets import QLabel, QProgressBar, QWidget

#: Windows 的「在 Windows 中显示动画」开关
SPI_GETCLIENTAREAANIMATION = 0x1042
SPIN_PERIOD_MS = 700
PROGRESS_EASE_MS = 240
SPIN_TICK_MS = 16


def system_reduce_motion() -> bool:
    """系统是否要求减少动效（Windows「动画效果」被关掉时为 True）。"""
    if sys.platform != "win32":
        return False
    try:
        enabled = ctypes.c_int(1)
        ok = ctypes.windll.user32.SystemParametersInfoW(
            SPI_GETCLIENTAREAANIMATION, 0, ctypes.byref(enabled), 0
        )
    except (AttributeError, OSError):
        return False
    if not ok:
        return False
    return not bool(enabled.value)


def repolish(widget: QWidget) -> None:
    """改 `setProperty` 之后让 QSS 的属性选择器重新生效。"""
    style = widget.style()
    style.unpolish(widget)
    style.polish(widget)
    widget.update()


def set_busy(widget: QWidget, busy: bool) -> None:
    """按钮的 rest -> busy -> done 状态机：禁用 + `busy` 属性驱动 QSS。"""
    busy = bool(busy)
    if bool(widget.property("busy")) == busy:
        widget.setEnabled(not busy)
        return
    widget.setProperty("busy", busy)
    widget.setEnabled(not busy)
    repolish(widget)


class SpinnerBadge(QWidget):
    """16px / 1.5px 朱砂弧：后台任务在跑的唯一动效信号。

    减少动效时**不转**，只画一个静态圆环 + 四分之一弧，表示「忙但不动」。
    """

    def __init__(self, parent: QWidget | None = None, size: int = 16, color: str = ""):
        super().__init__(parent)
        self._size = max(12, int(size))
        self._color = QColor(color or "#a63d2e")
        self._track = QColor(self._color)
        self._track.setAlphaF(0.30)
        self._reduced = system_reduce_motion()
        self._running = False
        self._elapsed = 0.0
        self._angle = 0.0
        self.setFixedSize(self._size, self._size)
        self.setAttribute(Qt.WA_TransparentForMouseEvents, True)
        self.setVisible(False)
        self._timer = QTimer(self)
        self._timer.setInterval(SPIN_TICK_MS)
        self._timer.timeout.connect(self._tick)

    # ---- 查询（测试与外部同步用） ----
    @property
    def reduced(self) -> bool:
        return self._reduced

    @property
    def running(self) -> bool:
        return self._running

    @property
    def angle(self) -> float:
        return self._angle

    def set_reduced_motion(self, reduced: bool) -> None:
        self._reduced = bool(reduced)
        if self._running:
            self.set_running(True)

    def set_running(self, running: bool) -> None:
        running = bool(running)
        self._running = running
        self.setVisible(running)
        if running and not self._reduced:
            self._timer.start()
        else:
            self._timer.stop()
            self._elapsed = 0.0
            self._angle = 0.0
            self.update()

    def _tick(self) -> None:
        self._elapsed = (self._elapsed + SPIN_TICK_MS) % SPIN_PERIOD_MS
        self._angle = 360.0 * self._elapsed / SPIN_PERIOD_MS
        self.update()

    def paintEvent(self, _event) -> None:  # noqa: N802 (Qt 命名)
        side = self._size
        rect = QRectF(1.5, 1.5, side - 3.0, side - 3.0)
        painter = QPainter(self)
        painter.setRenderHint(QPainter.Antialiasing, True)
        track = QPen(self._track, 1.5)
        track.setCapStyle(Qt.RoundCap)
        painter.setPen(track)
        painter.drawArc(rect, 0, 360 * 16)
        arc = QPen(self._color, 1.5)
        arc.setCapStyle(Qt.RoundCap)
        painter.setPen(arc)
        start = -90.0 if self._reduced else -self._angle
        painter.drawArc(rect, int(start * 16), int(-90 * 16))
        painter.end()


class SmoothProgressBar(QProgressBar):
    """2–3px 发丝线轨道 + 240ms `OutCubic` 值插值。

    `setRange(0, 0)` 的系统跑马灯不再使用：不确定进度交给 `SpinnerBadge`。
    """

    def __init__(self, parent: QWidget | None = None, height: int = 3):
        super().__init__(parent)
        self._reduced = system_reduce_motion()
        self.setTextVisible(False)
        self.setFixedHeight(height)
        self._anim = QPropertyAnimation(self, b"value", self)
        self._anim.setDuration(0 if self._reduced else PROGRESS_EASE_MS)
        self._anim.setEasingCurve(QEasingCurve.OutCubic)

    @property
    def reduced(self) -> bool:
        return self._reduced

    def animate_to(self, current: int, total: int) -> None:
        total = max(1, int(total))
        target = max(0, min(total, int(current)))
        self._anim.stop()
        if self.minimum() != 0 or self.maximum() != total:
            self.setRange(0, total)
        if self._reduced:
            self.setValue(target)
            return
        self._anim.setStartValue(self.value())
        self._anim.setEndValue(target)
        self._anim.start()

    def finish(self) -> None:
        """收尾：把动画推到末尾并停住，避免下一次推进从半路开始。"""
        self._anim.stop()
        self.setValue(self.maximum())


class ResultPill(QLabel):
    """语义结果胶囊：成功/失败/提醒各用一枚软底，不再是一行灰字。"""

    def __init__(self, parent: QWidget | None = None):
        super().__init__("", parent)
        self.setObjectName("resultPill")
        self.setWordWrap(True)
        self.setVisible(False)

    @property
    def tone(self) -> str:
        return str(self.property("tone") or "")

    def show_result(self, text: str, tone: str = "muted") -> None:
        text = text or ""
        if self.tone != tone:
            self.setProperty("tone", tone)
            repolish(self)
        self.setText(text)
        self.setVisible(bool(text))

    def clear(self) -> None:
        self.setText("")
        self.setVisible(False)
