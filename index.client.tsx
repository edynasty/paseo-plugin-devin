import type { PluginClientContext } from "@getpaseo/plugin/client";
import { DevinModelPickerItem } from "./client/model-picker.js";

export default function contribute(client: PluginClientContext) {
  client.addComposerItem({
    id: "devin-model-picker",
    Component: DevinModelPickerItem,
  });
  return () => {};
}
