"""动效基元：旋转徽章、平滑进度条、结果胶囊、减少动效探测。

全部在 offscreen 下跑，不依赖真实窗口；减少动效是「强制开关」而不是读系统，
所以这些用例在开/关动画的机器上结果一致。
"""

from __future__ import annotations

import os

os.environ.setdefault("QT_QPA_PLATFORM", "offscreen")

from PySide6.QtCore import QAbstractAnimation
from PySide6.QtWidgets import QApplication, QPushButton

from infohub.ui.motion import (
    PROGRESS_EASE_MS,
    ResultPill,
    SmoothProgressBar,
    SpinnerBadge,
    set_busy,
    system_reduce_motion,
)

APP = QApplication.instance() or QApplication([])


def test_system_reduce_motion_is_a_stable_boolean() -> None:
    first = system_reduce_motion()
    assert isinstance(first, bool)
    assert system_reduce_motion() is first


def test_spinner_freezes_to_a_static_ring_when_reduced() -> None:
    badge = SpinnerBadge(size=16)
    badge.set_reduced_motion(True)
    badge.set_running(True)
    assert badge.running is True
    assert badge.reduced is True
    assert badge.isVisible() is True
    assert badge._timer.isActive() is False  # noqa: SLF001 - 内部计时器就是被测行为
    assert badge.angle == 0.0
    # 静态环也必须能画出来（paintEvent 不抛异常）
    assert badge.grab().isNull() is False


def test_spinner_rotates_when_motion_is_allowed() -> None:
    badge = SpinnerBadge(size=16)
    badge.set_reduced_motion(False)
    badge.set_running(True)
    assert badge._timer.isActive() is True  # noqa: SLF001
    badge._tick()  # noqa: SLF001
    badge._tick()  # noqa: SLF001
    assert 0.0 < badge.angle < 360.0
    badge.set_running(False)
    assert badge._timer.isActive() is False  # noqa: SLF001
    assert badge.angle == 0.0
    assert badge.isVisible() is False


def test_smooth_progress_interpolates_then_snaps_under_reduced_motion() -> None:
    animated = SmoothProgressBar()
    animated.animate_to(5, 10)
    assert animated.maximum() == 10
    assert animated._anim.duration() == PROGRESS_EASE_MS  # noqa: SLF001
    assert animated._anim.state() == QAbstractAnimation.State.Running  # noqa: SLF001
    animated.finish()
    assert animated.value() == 10

    reduced = SmoothProgressBar()
    reduced._reduced = True  # noqa: SLF001 - 直接测试「减少动效」分支
    reduced._anim.setDuration(0)  # noqa: SLF001
    reduced.animate_to(4, 8)
    assert reduced.value() == 4
    assert reduced.maximum() == 8


def test_smooth_progress_clamps_out_of_range_values() -> None:
    bar = SmoothProgressBar()
    bar._reduced = True  # noqa: SLF001
    bar.animate_to(99, 10)
    assert bar.value() == 10
    bar.animate_to(-3, 10)
    assert bar.value() == 0


def test_result_pill_carries_semantic_tone() -> None:
    pill = ResultPill()
    assert pill.isVisible() is False
    pill.show_result("已连接：企微 OK", "success")
    assert pill.tone == "success"
    assert pill.text() == "已连接：企微 OK"
    assert pill.isVisible() is True
    pill.show_result("失败：timeout", "danger")
    assert pill.tone == "danger"
    pill.clear()
    assert pill.text() == ""
    assert pill.isVisible() is False


def test_set_busy_drives_button_property_and_enabled_state() -> None:
    button = QPushButton("测试推送")
    set_busy(button, True)
    assert button.property("busy") is True
    assert button.isEnabled() is False
    set_busy(button, False)
    assert button.property("busy") is False
    assert button.isEnabled() is True
