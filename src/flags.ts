import type { ArgsDef } from "citty";
import { quoted } from "./util.js";

// Why a command cannot take its arguments as they are given, for a parser that drops some of them,
// returns a repeated flag as an array and obeys a value that starts with a dash as another flag.
export const argumentsRefusal = (
  rawArgs: readonly string[],
  wordsOfNoFlag: readonly unknown[],
  declared: ArgsDef,
): string | undefined => {
  const lost = [
    ...rawArgs.filter(
      (raw, index) =>
        /^-(?!-)|^--[-=]/.test(raw) ||
        Object.entries(declared).some(
          ([name, { type }]) =>
            isCamelCaseSpelling(raw, name) ||
            isNegationWithValue(raw, name) ||
            (type === "boolean" && raw === `--${name}=`),
        ) ||
        (raw.startsWith("-") && takesValue(rawArgs[index - 1] ?? "", declared)),
    ),
    ...wordsOfNoFlag.filter((word) => word !== "").map(String),
  ];
  const repeated = Object.keys(declared).filter(
    (name) => rawArgs.filter((raw) => flagName(raw) === name).length > 1,
  );
  return lost.length > 0
    ? `cannot use the argument(s) ${[...new Set(lost)].map(quoted).join(", ")} — expected flags as --help spells them, each value right after its flag, a list quoted as one value, and no value that starts with a dash`
    : repeated.length > 0
      ? `${repeated.map((name) => `--${name}`).join(", ")} given more than once — expected each flag once, with a list's hosts in one value`
      : undefined;
};

const isCamelCaseSpelling = (raw: string, name: string): boolean =>
  name.includes("-") && flagName(raw) === camelCase(name);

const isNegationWithValue = (raw: string, name: string): boolean =>
  flagName(raw) === name && /^--no-[^=]+=/.test(raw);

const takesValue = (raw: string, declared: ArgsDef): boolean =>
  Object.entries(declared).some(([name, { type }]) => type === "string" && raw === `--${name}`);

const flagName = (raw: string): string | undefined => /^--(?:no-)?([^=]+)/.exec(raw)?.[1];

const camelCase = (name: string): string =>
  name.replace(/-(\w)/g, (_hyphenated, letter: string) => letter.toUpperCase());
