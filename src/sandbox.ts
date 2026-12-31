// The untrusted review agent's network jail as one sandbox-runtime (`srt`) settings file (data, not
// shell). The allowlist is the model endpoint the CLI actually dials plus any consumer-supplied
// hosts; the host-side proxy denies everything else. The filesystem stays open apart from a few read
// masks over what the runner leaves behind — the threat this closes is exfil of the burner key and the
// job token, not the throwaway runner's disk — so the agent still reads the worktree and writes its
// draft freely.

import { quoted } from "./util.js";

export interface SandboxConfig {
  readonly network: {
    readonly allowedDomains: readonly string[];
    readonly deniedDomains: readonly string[];
    readonly allowAllUnixSockets?: true;
  };
  readonly filesystem: {
    readonly allowRead: readonly string[];
    readonly denyRead: readonly string[];
    readonly allowWrite: readonly string[];
    readonly denyWrite: readonly string[];
  };
}

export type Parsed<T> =
  | { readonly kind: "ok"; readonly value: T }
  | { readonly kind: "refused"; readonly reason: string };

// The model host from api_base_url (ANTHROPIC_BASE_URL) — the single source of truth for the endpoint
// the CLI dials, rather than a hardcoded vendor. Bare hostname (no scheme/port/path) to match the
// proxy's hostname rule. Refuses rather than yield an entry that would deny the model itself.
export const deriveModelHost = (apiBaseUrl: string): Parsed<string> => {
  const host =
    /^\s*https?:\/\//i.test(apiBaseUrl) && URL.canParse(apiBaseUrl)
      ? new URL(apiBaseUrl).hostname
      : "";
  return isJailHost(host) && !host.startsWith("*")
    ? { kind: "ok", value: host }
    : {
        kind: "refused",
        reason: `could not derive the model host from api_base_url ${quoted(apiBaseUrl)} — expected a URL like https://api.deepseek.com/anthropic, whose host is ${JAIL_HOST_FORM}`,
      };
};

const JAIL_HOST_FORM = "a dotted name such as pypi.org";

// What sandbox-runtime both loads and can match: one entry that its schema rejects keeps the jail from
// starting, and a name that differs from its URL-parsed form, apart from case, is never the one a
// request carries.
const isJailHost = (host: string): boolean =>
  host.length <= 255 &&
  /^(?!-)(?:localhost|(?:\*\.)?[\w-]+(?:\.[\w-]+)+)$/.test(host) &&
  URL.canParse(`http://${host}`) &&
  new URL(`http://${host}`).hostname === host.toLowerCase();

// Built-in model-provider host suffixes the derived allowlist entry is expected to match. The jail
// auto-derives its sole egress allowlist from api_base_url, so a typo'd or stale value now fails OPEN —
// it dials, and hands MODEL_API_KEY to, whatever host that variable names (the old fixed, PR-reviewed
// allowlist failed CLOSED instead). A derived host outside these providers (and any consumer-declared
// host) is warned about loudly by the `sandbox-config` command, or rejected under `--strict-host`.
const KNOWN_MODEL_HOST_SUFFIXES = ["anthropic.com", "deepseek.com"] as const;

// True when host is a SUBDOMAIN of a built-in provider (the model API always lives on a subdomain like
// api.*, so the bare registrable domain is itself treated as a typo — e.g. a dropped "api." — and the
// `.`-prefixed suffix keeps the boundary honest, so notanthropic.com and api.anthropic.com.evil.com are
// both unknown), or an EXACT match for a consumer-declared host. A consumer on another provider declares
// their host so it passes while a typo of it (a different exact string) does not. Both sides are
// normalized (lowercased, trailing FQDN dot dropped) so a case/dot variant of a declared host still
// matches — deriveModelHost returns a URL-parser-lowercased hostname while a declared token is as typed.
export const isKnownModelHost = (host: string, declared: readonly string[] = []): boolean => {
  const normalize = (h: string): string => h.replace(/\.$/, "").toLowerCase();
  const target = normalize(host);
  return (
    declared.some((d) => normalize(d) === target) ||
    KNOWN_MODEL_HOST_SUFFIXES.some((suffix) => target.endsWith(`.${suffix}`))
  );
};

// The consumer's extra hosts (a reusable workflow's extra_endpoints input, the copied example's
// EXTRA_ENDPOINTS variable): the same whitespace-separated host[:port] list they already pass to
// harden-runner. Ports are dropped — the proxy matches on hostname (the only form validated on the
// runner), and for HTTPS-only egress a port scope adds nothing.
export const parseExtraEndpoints = (extra: string): Parsed<readonly string[]> => {
  const refused = splitWords(extra).filter((word) => !isJailHost(withoutPort(word)));
  return refused.length === 0
    ? { kind: "ok", value: splitHosts(extra) }
    : {
        kind: "refused",
        reason: `the jail cannot allow the extra host(s) ${refused.map(quoted).join(", ")} — expected a list separated by spaces, each one ${JAIL_HOST_FORM}, with an optional leading "*." and an optional :port`,
      };
};

export const splitHosts = (hosts: string): readonly string[] => splitWords(hosts).map(withoutPort);

const splitWords = (text: string): readonly string[] =>
  text.split(/\s+/).filter((word) => word.length > 0);

const withoutPort = (host: string): string => host.replace(/:\d+$/, "");

// The system logs are always masked inside the jail: setup steps log under sudo, and sudo records each
// command line, environment included (a Nix installer's carries the job token), where the runner user
// can read it. Opening Unix sockets (the Nix daemon's) is all-or-nothing on Linux, so it also masks
// /run: the host's root daemons there (systemd-resolved over varlink or D-Bus, which would carry DNS out
// of the jail, snapd, journald, PID 1's notify socket) stay out of reach.
export const buildSandboxConfig = (opts: {
  readonly modelHost: string;
  readonly extraHosts?: readonly string[];
  readonly allowUnixSockets?: boolean;
}): SandboxConfig => ({
  network: {
    allowedDomains: [...new Set([opts.modelHost, ...(opts.extraHosts ?? [])])],
    deniedDomains: [],
    ...(opts.allowUnixSockets === true ? { allowAllUnixSockets: true as const } : {}),
  },
  filesystem: {
    allowRead: [],
    denyRead: ["/var/log", "/run/log", ...(opts.allowUnixSockets === true ? ["/run"] : [])],
    allowWrite: ["/"],
    denyWrite: [],
  },
});
