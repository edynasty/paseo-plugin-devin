import type { PluginServerContext } from "@getpaseo/plugin/server";
import { devinCatalogRpc } from "./shared/catalog.js";
import { createDevinProviderController } from "./server/provider.js";

export default function contribute(server: PluginServerContext) {
  const controller = createDevinProviderController();
  server.registerProvider(controller.registration);
  server.handle(devinCatalogRpc, async (input) => {
    return await controller.getUiCatalog({ refresh: input.refresh });
  });
  return () => {};
}
