"""状态机端到端测试（FakeLLM，无网络）：react / replan / 对抗 / 预算。"""

from __future__ import annotations

import json
from pathlib import Path

from agent_pipeline.config import Settings
from agent_pipeline.protocol import TaskSpec
from agent_pipeline.runtime import run_once
from agent_pipeline.tools import ToolSpec


def _echo_spec() -> ToolSpec:
    return ToolSpec(
        name="echo",
        description="回显文本",
        schema={
            "type": "object",
            "properties": {"text": {"type": "string"}},
            "required": ["text"],
            "additionalProperties": False,
        },
        risk="read",
        handler=lambda args: f"echo:{args['text']}",
    )


def _json(payload: dict) -> dict:
    return {"text": json.dumps(payload, ensure_ascii=False)}


def test_react_happy_path_runs_tool_then_answers(runtime_factory, tmp_path) -> None:
    script = [
        _json({"steps": [{"goal": "拿到工具输出", "done_when": "观测里出现 echo:hi"}]}),
        {"text": "先查一下", "tool_calls": [{"id": "c1", "name": "echo", "arguments": {"text": "hi"}}]},
        {"text": "已经拿到了"},
        _json({"verdict": "done", "reasons": ["观测里有 echo:hi"]}),
        _json({"score": 0.9, "blocking_issues": []}),
        _json({"answer": "结论：hi", "citations": []}),
    ]
    runtime = runtime_factory(script, tools=[_echo_spec()])

    result, row = run_once(runtime, TaskSpec(goal="验证工具链路", cwd="."))

    assert result.status == "ok"
    assert result.answer == "结论：hi"
    assert result.observations and result.observations[0].call_id == "c1"
    assert result.observations[0].ok is True
    assert result.observations[0].tool == "echo"
    assert result.llm_calls == 6
    assert row["status"] == "ok"
    assert row["task"]["goal"] == "验证工具链路"

    log_file = Path(runtime.settings.log_path)
    assert log_file.exists(), "每个 run 必须落一行日志（调优的数据来源）"
    assert len(log_file.read_text(encoding="utf-8").strip().splitlines()) == 1

    metrics = runtime.metrics.expose().decode("utf-8")
    assert 'pipeline_runs_total{status="ok"} 1.0' in metrics
    assert "pipeline_node_duration_seconds" in metrics
    assert len(runtime.llm.calls) == 6


def test_replan_resets_plan_and_keeps_going(runtime_factory) -> None:
    script = [
        _json({"steps": [{"goal": "旧计划", "done_when": "不可验证"}]}),
        {"text": "这一步不需要工具"},
        _json({"verdict": "replan", "reasons": ["完成条件不可验证"], "next_step": 0}),
        _json({"steps": [{"goal": "新计划", "done_when": "有可观测证据"}]}),
        {"text": "新计划也不需要工具"},
        _json({"verdict": "done", "reasons": ["证据充分"]}),
        _json({"score": 0.85, "blocking_issues": []}),
        _json({"answer": "按新计划完成", "citations": []}),
    ]
    runtime = runtime_factory(script)

    result, row = run_once(runtime, TaskSpec(goal="计划被打回后重规划", cwd="."))

    assert result.status == "ok"
    assert result.answer == "按新计划完成"
    assert row["replans"] == 1
    assert len(result.reflections) == 2
    assert result.reflections[0].verdict == "replan"


def test_replan_exhaustion_stops_in_node_and_keeps_stop_reason(runtime_factory, tmp_path) -> None:
    """Reflect 打回次数用尽时，收口原因必须由节点写进图状态。

    条件边对 state 的改动不保证进图状态（LangGraph 只提交节点返回值）；
    以前只在 route_after_reflect 里写 stop_reason，结果多跑一整轮
    plan→execute→reflect，而且最终 stop_reason 丢了、状态被误报成 ok。
    """
    # 第 4 条同时带 steps 和 answer：旧路径会拿它当第二轮计划继续跑，
    # 新路径拿它当收口答复；这样一条脚本能同时验证「不多跑一轮」。
    script = [
        _json({"steps": [{"goal": "反复打回", "done_when": "拿不到"}]}),
        {"text": "执行完了"},
        _json({"verdict": "replan", "reasons": ["再来一轮"]}),
        _json(
            {
                "steps": [{"goal": "不该跑到的第二轮", "done_when": "用尽后不该再规划"}],
                "answer": "按重规划预算收口",
                "citations": [],
            }
        ),
        {"text": "不该跑到的执行"},
        _json({"verdict": "replan", "reasons": ["又来一轮"]}),
        _json({"answer": "旧行为的多跑一轮答复", "citations": []}),
    ]
    settings = Settings(log_path=str(tmp_path / "runs.jsonl"), db_path=":memory:").with_budget(
        max_replans=1
    )
    runtime = runtime_factory(script, settings=settings)

    result, row = run_once(runtime, TaskSpec(goal="重规划到上限", cwd="."))

    assert row["replans"] == 1
    assert row["stop_reason"] == "max_replans"
    assert result.stop_reason == "max_replans"
    assert len(runtime.llm.calls) == 4, "用尽后不应再跑一轮 plan→execute→reflect"


def test_adversarial_loop_uses_real_coverage(runtime_factory) -> None:
    reports = [
        {"coverage": 0.5, "output": "TOTAL 50%", "ok": True},
        {"coverage": 0.95, "output": "TOTAL 95%", "ok": True},
    ]

    def coverage_runner() -> dict:
        return reports.pop(0)

    script = [
        _json({"steps": [{"goal": "实现并测到位", "done_when": "覆盖率 >= 90%"}]}),
        {"text": "实现完成"},
        _json({"verdict": "done", "reasons": ["功能可用"]}),
        _json({"score": 0.5, "blocking_issues": ["覆盖率不足"]}),
        _json({"summary": "补齐分支测试"}),
        _json({"bugs": []}),
        _json({"summary": "再补边界用例"}),
        _json({"bugs": []}),
        _json({"score": 0.92, "blocking_issues": []}),
        _json({"answer": "覆盖率达标", "citations": []}),
    ]
    runtime = runtime_factory(script, coverage_runner=coverage_runner)

    result, row = run_once(
        runtime,
        TaskSpec(goal="把覆盖率拉到 90% 以上", cwd=".", mode="adversarial", coverage_target=0.9),
    )

    assert result.status == "ok"
    assert result.coverage == 0.95
    assert row["adversarial_round"] == 2
    assert row["adversarial_passed"] is True
    assert result.answer == "覆盖率达标"


def test_budget_exhaustion_does_not_call_model_again(runtime_factory, tmp_path) -> None:
    settings = Settings(log_path=str(tmp_path / "runs.jsonl"), db_path=":memory:").with_budget(max_llm_calls=2)
    script = [
        _json({"steps": [{"goal": "先做第一步", "done_when": "有观测"}]}),
        {"text": "第一步完成"},
    ]
    runtime = runtime_factory(script, settings=settings)

    result, row = run_once(runtime, TaskSpec(goal="预算很小的任务", cwd="."))

    assert result.status == "budget"
    assert "预算已用尽" in result.answer
    assert len(runtime.llm.calls) == 2, "预算耗尽后不能再调模型（否则预算形同虚设）"
    assert row["stop_reason"] == "llm_calls"

def test_critic_rejection_replans_once(runtime_factory) -> None:
    """评审不过要真的重规划（而不是拿同一份计划再跑一遍）。"""
    script = [
        _json({"steps": [{"goal": "实现主流程", "done_when": "能跑通"}]}),
        {"text": "初版实现"},
        _json({"verdict": "done", "reasons": ["能跑"]}),
        _json({"score": 0.3, "blocking_issues": ["没处理异常分支"]}),
        _json({"steps": [{"goal": "补异常分支", "done_when": "异常有测试覆盖"}]}),
        {"text": "补上异常处理"},
        _json({"verdict": "done", "reasons": ["补完了"]}),
        _json({"score": 0.9, "blocking_issues": []}),
        _json({"answer": "完成", "citations": []}),
    ]
    runtime = runtime_factory(script)

    result, row = run_once(runtime, TaskSpec(goal="做个能用的功能", cwd="."))

    assert result.status == "ok"
    assert row["replans"] == 1
    assert row["stop_reason"] is None
    assert [step.goal for step in result.plan] == ["补异常分支"]
    assert len(runtime.llm.calls) == 9


def test_critic_blocked_when_replans_exhausted(runtime_factory) -> None:
    """重规划次数用尽就如实收口，不能无限重来。"""
    from dataclasses import replace

    script = [
        _json({"steps": [{"goal": "实现", "done_when": "能跑"}]}),
        {"text": "一版"},
        _json({"verdict": "done", "reasons": ["能跑"]}),
        _json({"score": 0.2, "blocking_issues": ["完全不行"]}),
        _json({"answer": "没做出来", "citations": []}),
    ]
    runtime = runtime_factory(script)
    runtime.settings = replace(
        runtime.settings,
        budget=replace(runtime.settings.budget, max_replans=0),
    )

    result, row = run_once(runtime, TaskSpec(goal="实现", cwd="."))

    assert row["stop_reason"] == "critic_blocked"
    assert row["replans"] == 0
    assert len(runtime.llm.calls) == 5
    assert result.status == "ok"
