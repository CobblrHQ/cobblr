// Which marketplace modules an image is built with.
//
// cobblr-modules.json names the product whose definition holds the list, or
// holds it itself (a fixture, or an operator's own file). A product may leave
// the list out: then nothing is installed.

/**
 * @param {{ product_definition?: string, registry_url?: string, modules?: any[] }} config
 * @param {(path: string) => { installation?: { registry_url?: string, modules?: any[] } }} read
 * @returns {{ registry_url?: string, modules?: any[] }}
 */
export function installList(config, read) {
  if (!config.product_definition) return config;
  return read(config.product_definition).installation ?? { modules: [] };
}
