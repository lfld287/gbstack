---
name: polish
description: >-
  仅在 /swarm 会话中或用户显式触发 `/polish`（loop-until-good / lug）时使用。执行「审查 → 裁决 → 拆步修复 → 验证 → 复审」闭环直到无阻塞问题，最多 3 轮；满 3 轮仍有问题时停下询问用户是否继续。
disable-model-invocation: true
---

# 审查修复闭环（Polish）

仅在 `/swarm` 会话（由顶层 Coordinator 执行）或用户显式触发 `/polish` 时使用；普通对话不自动触发。非 Swarm 对话中若用户未明确要求单机执行，先提示切入 `/swarm` 以获得独立隔离审查与修复；仅在用户确认后才在当前会话执行，并如实披露缺失的独立角色覆盖。

与 [`interrogate`](../interrogate/SKILL.md)（单轮只审不修）和 [`council`](../council/SKILL.md)（三家重型评议）分工：默认走常规 `slots.review` 与 `slots.implement`，聚焦把已定范围内的改动修到无阻塞问题。

## 1. 界定范围与验收标准

- 用一句话界定目标、允许改动路径与指定验证命令。未指定范围时，以基准分支与 `HEAD` 的 merge-base 对照当前工作树，纳入范围内的暂存、未暂存及相关未跟踪变更。
- 意图、验收标准或允许路径不明时，先向用户确认，再启动第 1 轮。

## 2. 解析角色与预检

- 按 [`subagent-first`](../subagent-first/SKILL.md) 第二节定位 `<PLUGIN_ROOT>`，解析 `slot review`（用户明确指定其他审查组或工具时改用对应 `review <id>` 或 `role <id>`）与 `slot implement`。按 `slot review` 返回的 `kind` 分支：`kind == "review"` 读取 `review.memberRoles` 并用 `--review <review.id>` 预检；`kind == "role"` 读取单个只读 `role`（无 `review.memberRoles` / `review.onIncomplete`）并用 `--role <role.id>` 预检。
- 槽位缺失（退出 `3`）或配置校验失败（退出 `1`）时立即停止并报告。`requiresCliPreflight` 为真时，按协调手册完成只读预检与回退判定。

## 3. 审查 → 修复 → 复审闭环（最多 3 轮）

每完成一次完整审查记为 **Round N**，默认上限 **3 轮**（用户明确指定其他轮次上限时从其要求）。若启用 `update_steps`，按 [`subagent-first`](../subagent-first/SKILL.md) 第三节维护轮次与切片进度（超 12 步时折叠已完结轮次或按批展开）。

1. **只读审查（Review）**　在固定快照上并行派发 `slots.review` 的严格只读审查成员（`kind == "review"` 时派发 `review.memberRoles`，`kind == "role"` 时派发单个只读 `role`；依 [`subagent-first`](../subagent-first/SKILL.md) 第二、四节传模型、附 `promptPath` 并核对提供商覆盖，若要求异构覆盖而仅配置单角色则标 `未审完:`）。本轮全部阻塞审查成员返回前，禁止修改同一工作区文件。
2. **裁决（Triage）**　Coordinator 逐条核验代码与运行时证据，执行 [`subagent-first`](../subagent-first/SKILL.md) 第四节的反过度防御与「是否值得做」裁决：剔除假想边界、无运行时证据的空值/兜底保护、纯风格抱怨与低 ROI 项。涉及公共接口变更、扩大范围或不可逆操作前，停下请用户拍板。
3. **提前收敛或异常中止**
   - 任一阻塞审查成员失败或返回 `未审完:` 时，`kind == "review"` 按 `review.onIncomplete` 处理，`kind == "role"` 直接停止循环并披露缺项，严禁按“没问题”放行。
   - 全部阻塞审查成员完整完成且满足提供商覆盖，且**无经裁决值得修的阻塞项** → 立即结束循环并汇报收敛结果。
4. **拆分修复与验证（Split, Fix & Verify）**　仅当未达轮次上限（默认 `N < 3`）且存在经裁决值得修的阻塞项时，确认全部审查成员已停审。**先拆后派**：禁止将本轮全部阻塞项一次性整包丢给单个 `worker`；按 [`subagent-first`](../subagent-first/SKILL.md) 第三节以独立文件、模块或问题域拆分修复切片并决定豁免，立即更新 `update_steps` 逐项列出本轮（或当前批）修复切片。**分步或并行推进**：无同文件冲突且无依赖的切片可用 `share`/`branch` 隔离并行派发 `worker`（`slots.implement`）并在合入主工作区后复验总 diff；同文件或有依赖的切片严格串行分批推进，每批写前重新采集当前态基线并逐批验证（Coordinator 不代写业务代码；其间未推进或复验失败仍合计受 [`subagent-first`](../subagent-first/SKILL.md) 第四节单任务非审查返工上限约束）。**本轮统一复验**：本轮全部切片合入验收并在统一快照跑通指定验证命令后，再送入 `Round N+1` 复审。
5. **满 3 轮硬停并询问用户**　完成第 3 轮审查后若**仍有未解决的阻塞项**，**立即停止循环，严禁自动进入第 4 轮**。汇总前 3 轮已解决项、剩余阻塞项、验证输出与继续成本，明确询问用户是否继续下一轮（或开启下一批最多 3 轮），获批后再继续。

## 输出

按实际轮次给出简洁闭环摘要：

- **最终状态**：`已收敛（第 N 轮）` / `满 3 轮仍有问题，待确认是否继续` / `未审完`
- **逐轮记录**：每轮采纳修复项、驳回项及理由、实跑验证命令与结果
- **剩余问题与待决项**：无则写「无」；满 3 轮未收敛时附上明确的是否继续选项
