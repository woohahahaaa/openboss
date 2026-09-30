# 备注：`get.session_message` 能力暂时下线

## 这是什么

EYE 插件对外暴露的一个能力（capability）：`get.session_message`。

它属于「截取/归档型」——插件在进程内把收到的**会话生命周期事件**（空闲 / 中断 / 删除等）写进一个本地归档，这个能力负责从归档里读出来回答。和 `get.user_message` / `get.agent_message` 是同一类。

## 为什么下线

**查下来没有任何消费方：**

- Center（Go）代码里**没有任何地方调用**它。
- 设计文档（`Architecture.md` §4）也写明了：这类归档能力 **Center 不主动拉取**。
- 前端也没有引用。

也就是说，它目前是个「定义了、但没人用」的能力；具体给谁用、有什么用，暂时不清楚。

## 怎么处理的

- opencode / openclaw / workbuddy 三个宿主的实现，已改成返回 **unsupported**（等价于把能力注释掉）；chatgpt 本来就是 unsupported。
- 原实现（读取 `session-lifecycle.ts` 归档）**保留在 git 历史里**，需要时恢复。
- `session-lifecycle.ts` 归档模块本身**暂未删除**（仍在记录），只是没人在读了。

## 影响

**没有影响**——本来就没有调用方。

## 待办

想清楚这个能力到底要不要、给谁用之后，再决定：恢复实现，还是彻底删除（连同归档模块一起）。
