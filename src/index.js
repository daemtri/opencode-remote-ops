import { Plugin, Rpc } from "@opencode/plugin";
import { createRemoteOps } from "./server.js";

export default Plugin.define({
  id: "remote-ops",
  async setup(ctx) {
    return createRemoteOps(ctx, { defineRpc: (definition) => Rpc.define(definition) });
  },
});
