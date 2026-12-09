import { existsSync, readFileSync } from "node:fs";

interface ParsedEnv {
  values: Record<string, string>;
  /** Names the file exports, so the commands devbox runs see them too. */
  exported: Set<string>;
  /** Problems, each named by file and line number and never by content. */
  problems: string[];
}

type Lookup = (name: string) => string | undefined;

const NAME = "[A-Za-z_][A-Za-z0-9_]*";

/**
 * Read a settings file the way a shell reads it when it sources the file,
 * for the subset these files use: `KEY=value` with optional `export`, single
 * or double quotes, `$VAR` and `${VAR}` outside single quotes, a leading
 * `~/`, `#` comments, `export NAME`, and `. file` to include another file.
 * Nothing in the file is executed; any other line is reported as a problem.
 */
export function parseEnv(text: string, lookup: Lookup, source = "settings", into?: ParsedEnv): ParsedEnv {
  const parsed = into ?? { values: {}, exported: new Set<string>(), problems: [] };
  const resolve = (name: string): string => parsed.values[name] ?? lookup(name) ?? "";
  // One shell word: quoted and bare pieces side by side, ending at the first
  // unquoted space. What follows (a comment) is dropped.
  const word = (raw: string): string => {
    let value = "";
    let rest = raw;
    if (rest === "~" || /^~[/\s]/.test(rest)) {
      value = resolve("HOME");
      rest = rest.slice(1);
    }
    while (rest !== "" && !/^\s/.test(rest)) {
      const single = /^'([^']*)'/.exec(rest);
      const double = /^"((?:[^"\\]|\\.)*)"/.exec(rest);
      const bare = /^(?:[^\s'"\\]|\\.)+/.exec(rest);
      const piece = single ?? double ?? bare;
      if (!piece) {
        value += rest; // an unclosed quote: keep the text as it is
        break;
      }
      if (single) value += single[1];
      else {
        // Expand first, so an escaped \$ stays a literal dollar sign.
        const text = (double ? (double[1] as string) : piece[0]).replace(
          new RegExp(`\\\\(.)|\\$(?:\\{(${NAME})\\}|(${NAME}))`, "g"),
          (_, escaped, braced, bare) => (escaped !== undefined ? (double && !'"\\$`'.includes(escaped) ? `\\${escaped}` : escaped) : resolve(braced ?? bare)),
        );
        value += text;
      }
      rest = rest.slice(piece[0].length);
    }
    return value;
  };

  text.split("\n").forEach((raw, index) => {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) return;
    const assignment = new RegExp(`^(export\\s+)?(${NAME})=(.*)$`).exec(line);
    if (assignment) {
      const name = assignment[2] as string;
      parsed.values[name] = word(assignment[3] as string);
      if (assignment[1] !== undefined) parsed.exported.add(name);
      return;
    }
    const exports = new RegExp(`^export((?:\\s+${NAME})+)$`).exec(line);
    if (exports) {
      for (const name of (exports[1] as string).trim().split(/\s+/)) parsed.exported.add(name);
      return;
    }
    const include = /^(?:\.|source)\s+(\S.*)$/.exec(line);
    if (include) {
      const path = word(include[1] as string);
      if (existsSync(path)) parseEnv(readFileSync(path, "utf8"), lookup, path, parsed);
      else parsed.problems.push(`${source} line ${index + 1}: cannot read ${path}`);
      return;
    }
    parsed.problems.push(`${source} line ${index + 1}: not a setting, ignored`);
  });
  return parsed;
}

/** The assignments in a file, or nothing when the file does not exist. */
export function readEnvFile(path: string, lookup: Lookup): Record<string, string> {
  if (!existsSync(path)) return {};
  return parseEnv(readFileSync(path, "utf8"), lookup, path).values;
}

/** Settings text with `name` set to `value` once, every other line kept and any earlier `name` lines dropped. */
export function withSetting(text: string, name: string, value: string): string {
  const assigns = new RegExp(`^\\s*#?\\s*(export\\s+)?${name}=`);
  const kept = text.split("\n").filter((line) => line.trim() !== "" && !assigns.test(line));
  return `${[...kept, `${name}=${value}`].join("\n")}\n`;
}
