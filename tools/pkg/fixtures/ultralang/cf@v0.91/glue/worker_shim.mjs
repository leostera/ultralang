// Minimal sample Cloudflare workerd shim packed inside ultralang/cf fixture.
export function createWorkerHandler(wasmInstance) {
  return {
    async fetch() {
      const code = wasmInstance?.exports?.cf_status_ok?.() ?? 200;
      return new Response("ok", { status: Number(code) });
    },
  };
}
