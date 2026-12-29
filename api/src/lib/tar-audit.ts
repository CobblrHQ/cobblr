/** Why a tarball's members are unsafe to extract, or null. `long` is `tar -tzvf`, `names` is `tar -tzf`. */
export function tarMemberProblem(long: string, names: string): string | null {
  const lines = (text: string) => text.split(/\r?\n/).filter((l) => l.trim().length > 0);
  for (const line of lines(long)) {
    // 'd' dir and '-' regular file only: a link, device, fifo or socket is how an extract escapes.
    const type = line[0];
    if (type !== "d" && type !== "-") {
      return `tarball contains a non-file member (type '${type}') — refusing to extract`;
    }
  }
  for (const name of lines(names)) {
    if (/^([/\\~]|[A-Za-z]:)/.test(name)) return `tarball member has an absolute path: ${name}`;
    if (name.split(/[/\\]/).includes("..")) return `tarball member escapes its directory (..): ${name}`;
  }
  return null;
}
