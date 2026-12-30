/** A WebGL context that accepts every call and counts them by name. */
export function fakeGl() {
  const calls: Record<string, number> = {};
  const gl = new Proxy({} as Record<string, unknown>, {
    get: (_, name: string) => {
      if (/^[A-Z0-9_]+$/.test(name)) return name.length;
      return () => {
        calls[name] = (calls[name] ?? 0) + 1;
        return /^(create|get)/.test(name) ? {} : undefined;
      };
    },
  });
  return { gl: gl as unknown as WebGL2RenderingContext, calls };
}
