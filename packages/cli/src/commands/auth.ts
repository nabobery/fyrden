import { TOKEN_SHAPE } from "../api.ts";
import { booleanFlag } from "../user/args.ts";
import type { Group } from "../user/command.ts";
import { readConfig, updateConfig, withLogin, withoutLogin } from "../user/config.ts";
import { CliError } from "../user/errors.ts";
import { blocks, fields, iso, section, table } from "../user/markdown.ts";
import { createClient, envToken, resolveOrigin } from "../user/session.ts";

export const authGroup: Group = {
  name: "auth",
  summary: "Log in to a Fyrden deployment's API and see which login a command uses.",
  notes: `Fyrden's API also answers GitHub's REST paths under /api/v3, so \`gh api\` works against it; gh's GraphQL-backed commands (gh pr, gh issue, gh auth login and most others) do not (docs/operations/limits.md).`,
  subcommands: {
    login: {
      summary:
        "check a token with meta.whoami and save it for the host (0600 file): from --token-stdin or FYRDEN_TOKEN, never an argument",
      synopsis: "--url ORIGIN [--token-stdin]",
      flags: { "--token-stdin": "boolean" },
      async run(ctx) {
        const config = await readConfig(ctx.configFile);
        const origin = resolveOrigin(ctx.args, ctx.io.env, { ...config, current: null });
        if (!origin)
          throw new CliError("usage", "--url (or FYRDEN_URL) names the host to log in to");
        let token: string | undefined;
        if (booleanFlag(ctx.args, "--token-stdin")) {
          token = (await ctx.io.readStdin()).trim();
          if (token) ctx.remember(token);
          if (!token || !TOKEN_SHAPE.test(token))
            throw new CliError(
              "usage",
              "stdin does not hold a token (printable characters, no spaces)",
            );
        } else token = envToken(ctx.io.env);
        if (!token)
          throw new CliError("usage", "pipe the token to --token-stdin, or set FYRDEN_TOKEN");
        const me = await createClient(ctx.io.fetch, origin, token).call("meta.whoami", {});
        const principal = me.handle ?? me.id;
        await updateConfig(ctx.configFile, (now) => withLogin(now, origin, { token, principal }));
        return {
          data: { host: origin, principal: { id: me.id, type: me.type, handle: me.handle } },
          markdown: `Logged in to ${origin} as ${principal} (${me.type}); saved in ${ctx.configFile}.`,
        };
      },
    },
    status: {
      summary:
        "who the active login is (meta.whoami): host, principal, token scopes, grant and agents",
      async run(ctx) {
        const session = await ctx.session();
        if (session.tokenSource === null)
          throw new CliError(
            "not_logged_in",
            `no token for ${session.origin}: run fyrden auth login, or set FYRDEN_TOKEN`,
          );
        const me = await session.client.call("meta.whoami", {});
        return {
          data: { host: session.origin, tokenSource: session.tokenSource, ...me },
          markdown: blocks(
            `# ${session.origin}`,
            fields([
              ["Principal", me.handle ?? me.id],
              ["Principal id", me.id],
              ["Type", me.type],
              ["Instance administrator", me.is_instance_admin ? "yes" : "no"],
              ["Token from", session.tokenSource === "config" ? "saved login" : "FYRDEN_TOKEN"],
              ["Token id", me.token.id],
              ["Token type", me.token.type],
              ["Scopes", me.token.scopes.join(", ") || "-"],
              ["Expires", iso(me.token.expires_at)],
              ["Grant", me.token.grant_id],
            ]),
            me.act.length > 0
              ? section(
                  "Acting agents",
                  table(
                    ["Agent", "Id"],
                    me.act.map((agent) => [agent.handle, agent.id]),
                  ),
                )
              : undefined,
          ),
        };
      },
    },
    logout: {
      summary: "forget the saved token for the host (--url, FYRDEN_URL or the current one)",
      async run(ctx) {
        const config = await readConfig(ctx.configFile);
        const origin = resolveOrigin(ctx.args, ctx.io.env, config);
        if (!origin || !Object.hasOwn(config.hosts, origin))
          throw new CliError("not_logged_in", `no saved login for ${origin ?? "any host"}`);
        await updateConfig(ctx.configFile, (now) => withoutLogin(now, origin));
        const stillSet = ctx.io.env.FYRDEN_TOKEN
          ? " FYRDEN_TOKEN is still set in this environment."
          : "";
        return {
          data: { host: origin, loggedOut: true },
          markdown: `Logged out of ${origin}.${stillSet}`,
        };
      },
    },
    hosts: {
      summary: "the hosts with a saved login (never their tokens)",
      async run(ctx) {
        const config = await readConfig(ctx.configFile);
        const hosts = Object.entries(config.hosts)
          .map(([host, login]) => ({
            host,
            principal: login.principal,
            current: host === config.current,
          }))
          .sort((a, b) => (a.host < b.host ? -1 : a.host > b.host ? 1 : 0));
        return {
          data: { hosts },
          markdown: table(
            ["Host", "Principal", "Current"],
            hosts.map((h) => [h.host, h.principal, h.current ? "yes" : ""]),
          ),
        };
      },
    },
  },
};
