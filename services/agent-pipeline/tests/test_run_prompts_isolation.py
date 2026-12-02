"""run_once 的提示词必须是一次 run 一份，不能借共享 Runtime 串台。

HTTP 服务只有一个 Runtime（4 路并发），旧的 run_once 直接改 runtime.prompts
再用 finally 还原：重叠的 run 会互相看见对方的临时提示词，最后结束的那个还会把
别人的灰度提示词永久留在共享对象上。
"""

from __future__ import annotations

from dataclasses import replace

from agent_pipeline.protocol import TaskSpec
from agent_pipeline.rollback import STAGE_CANARY
from agent_pipeline.runtime import run_once


def test_prompt_override_does_not_leak_into_nested_run(runtime_factory, monkeypatch):
    runtime = runtime_factory([])
    base = runtime.prompts["plan"]
    observed: dict[str, str] = {}

    def fake_pipeline(rt, task, *, run_id, config_version):
        observed[run_id] = rt.prompts["plan"]
        if run_id == "A":
            # A 还在管线里时 B 开工（真实服务里就是另一个线程）；
            # B 绝不能看见 A 这次专属的提示词。
            run_once(runtime, task, run_id="B", config_version=config_version)
        return {}

    monkeypatch.setattr("agent_pipeline.runtime.run_pipeline", fake_pipeline)
    run_once(
        runtime,
        TaskSpec(goal="验证提示词隔离"),
        run_id="A",
        config_version=999,
        prompts={"plan": "A_ONLY"},
    )

    assert observed == {"A": "A_ONLY", "B": base}
    assert runtime.prompts["plan"] == base


def test_canary_prompt_does_not_persist_on_shared_runtime(runtime_factory, monkeypatch):
    # Settings 是 frozen；用 replace 造一份「所有人进灰度」的配置。
    settings = replace(runtime_factory([]).settings, canary_ratio=1.0)
    runtime = runtime_factory([], settings=settings)
    canary = runtime.config_store.register({"prompts": {"plan": "CANARY"}}, promote=False)
    runtime.config_store._set_stage(canary.id, STAGE_CANARY)  # noqa: SLF001 - 测试里摆状态
    base = runtime.prompts["plan"]
    observed: dict[str, str] = {}

    def fake_pipeline(rt, task, *, run_id, config_version):
        observed[run_id] = rt.prompts["plan"]
        if run_id == "A":
            # B 在 A 仍持有灰度提示词时启动；B 不在灰度桶，必须看到基准提示词。
            run_once(runtime, task, run_id="B", config_version=canary.id)
        return {}

    monkeypatch.setattr("agent_pipeline.runtime.run_pipeline", fake_pipeline)
    run_once(runtime, TaskSpec(goal="验证灰度提示词不泄漏"), run_id="A")

    assert observed == {"A": "CANARY", "B": base}
    assert runtime.prompts["plan"] == base
