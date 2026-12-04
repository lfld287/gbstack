---
name: architect
description: >-
  用于 /architect、architect this、design this、架构设计，或直接写码会锁死错误结构的非平凡任务。先追踪现有系统，再比较类型、签名和模块边界。
disable-model-invocation: true
---

# 先定结构再实现

1. 写码前追踪变更触及的每个子系统与边界，找清状态归属、公共契约与调用方向。单机直接查证，Swarm 由 Coordinator 派 `scout` 查证，必要时派 `plan` 草拟方案。
2. 至少草拟两种真正不同的结构。用具体类型、签名和模块边界说明差异，比较实际调用方要掌握什么，以及每份状态由谁维护。
3. 按三条原则择优。每份状态只有一个所有者。每件事只有一种做法。让调用方知道得尽可能少。重大或有争议的设计先经 `interrogate`，或由 Swarm Coordinator 派独立的多视角只读评审并汇总。评审前不得单独定案或开工。
4. 进入已授权的实现后持续跟进。单机对照方案落实并核验，Swarm 由 Coordinator 对照方案验收 `worker` 的阶段交付。若同类补丁式 workaround 反复出现，立刻停止叠补丁，回到边界与方案重设。
