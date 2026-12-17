/**
 * What a release name gives, kept by the name: a list's order reads the same names at every pass (the test of each
 * search's finds, the list, the late looks), and reading one costs about 0.2 ms. Bounded: past `max` names the oldest go.
 */
export function keptByName<T>(read: (name: string) => T, max = 4000): (name: string) => T {
  const kept = new Map<string, T>();
  return name => {
    const had = kept.get(name);
    if (had !== undefined) return had;
    const value = read(name);
    if (kept.size >= max) kept.delete(kept.keys().next().value!);
    kept.set(name, value);
    return value;
  };
}
