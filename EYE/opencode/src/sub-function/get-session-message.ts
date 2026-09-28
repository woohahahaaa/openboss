// 暂未启用：capability "get.session_message"（会话生命周期归档查询）目前没有任何
// 消费方——Center 不主动拉取它，用途待定，故先返回 unsupported（等价于下线）。
// 说明见 EYE/_Design Doc/get-session-message-disabled.md；原实现（读
// session-lifecycle 归档）保留在 git 历史里，需要时恢复。

import { capabilityUnsupported } from "./errors.js";
import type {
  ActionResult,
  CapabilityContext,
  CapabilityDescriptor,
  GetSessionMessageInput,
  GetSessionMessageValue,
} from "./contract.js";

export const capability: CapabilityDescriptor = {
  name: "get.session_message",
  event: "get.session_message",
  file: "get-session-message.ts",
};

export async function getSessionMessage(
  _ctx: CapabilityContext,
  _input: GetSessionMessageInput,
): Promise<ActionResult<GetSessionMessageValue>> {
  return capabilityUnsupported("get.session_message 暂未启用（无消费方）");
}
