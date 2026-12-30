import { annotationSafe } from "./util.js";

export const annotate = (level: "error" | "warning", message: string): void => {
  process.stderr.write(`::${level}::${breakBracketCommands(annotationSafe(message))}\n`);
};

export const logLines = (text: string): void => {
  text.split(/\r\n|\r|\n/).forEach(logLine);
};

export const logLine = (message: string): void => {
  process.stderr.write(`${breakLeadingCommand(breakBracketCommands(annotationSafe(message)))}\n`);
};

const breakLeadingCommand = (line: string): string => line.replace(/^([\s\u0085]*):(?=:)/, "$1: ");

const breakBracketCommands = (line: string): string => line.replaceAll("##[", "## [");
