import { z } from "zod";

/**
 * Form schemas. They mirror the API's own rules (docs/api.md) so mistakes are caught before a
 * request is sent; the server remains the authority and validates everything again.
 */

export const PROJECT_GROUP = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
export const PREVIEW_SLUG = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
/** Site slug: 1 to 40 lowercase letters, digits and single hyphens, none at either end (the server folds upper case). */
export const SITE_SLUG = /^[a-z0-9](?:[a-z0-9-]{0,38}[a-z0-9])?$/;
export const ENV_NAME = /^[A-Z_][A-Z0-9_]{0,127}$/;
const RESERVED_ENV = new Set(["PORT", "HOST", "NODE_ENV", "PATH", "LD_PRELOAD", "LD_LIBRARY_PATH", "NODE_OPTIONS"]);
const PRINTABLE = (max: number) => new RegExp(`^[\\x21-\\x7e]{1,${max}}$`);
const DIGEST = /^[0-9a-f]{64}$/;
export const PROJECT_NAME_MAX = 64;

export const isReservedEnvName = (name: string): boolean =>
  RESERVED_ENV.has(name) || name.startsWith("MANYFORGE_") || name.startsWith("BUN_");

const optionalText = z
  .string()
  .optional()
  .transform((v) => (v ?? "").trim());

/** Empty means "no group"; anything else must be a group slug. */
const groupField = optionalText.pipe(
  z.union([z.literal(""), z.string().regex(PROJECT_GROUP, "Use de 1 a 40 letras minúsculas, dígitos e hífens, sem hífen nas pontas")]),
);

/** The server's rule: trimmed, 1 to 64 code points, no control, format or separator characters. */
const nameField = optionalText.pipe(
  z
    .string()
    .refine((v) => [...v].length <= PROJECT_NAME_MAX, `No máximo ${PROJECT_NAME_MAX} caracteres`)
    .refine((v) => !/[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(v), "Sem caracteres de controle ou quebras de linha"),
);

/**
 * The site address field: empty means "no slug" (the site answers at its short id). Upper case is folded like the server
 * does; the reserved names are the server's to refuse (`site_slug_reserved`), since part of that list is server config.
 */
const siteSlugField = optionalText.pipe(
  z.union([
    z.literal(""),
    z
      .string()
      .toLowerCase()
      .refine((v) => v.length <= 40, "No máximo 40 caracteres")
      .refine((v) => /^[a-z0-9-]+$/.test(v), "Use só letras minúsculas, dígitos e hífens")
      .refine((v) => !v.startsWith("-") && !v.endsWith("-"), "Sem hífen no começo ou no fim")
      .refine((v) => !v.includes("--"), "Sem hífens duplos")
      .refine((v) => SITE_SLUG.test(v), "Endereço inválido"),
  ]),
);

/** A number typed into an `<input type="number">`, which reports a string or a number. */
const numberInput = (message: string) => z.union([z.number(), z.string()]).pipe(z.coerce.number({ message }));

const digestField = z
  .string()
  .trim()
  .toLowerCase()
  .regex(DIGEST, "Digest são 64 caracteres hexadecimais");

export const loginSchema = z.object({ password: z.string().min(1, "Informe a senha") });

export const createProjectSchema = z
  .object({ name: nameField, group: groupField, slug: siteSlugField })
  .transform(({ name, group, slug }) => ({ ...(name ? { name } : {}), ...(group ? { group } : {}), ...(slug ? { slug } : {}) }));

/** `slug` is `null` to clear it; the screen sends it only when it changed (and only to a server that has site slugs). */
export const projectSettingsSchema = z
  .object({ name: nameField, group: groupField, slug: siteSlugField })
  .transform(({ name, group, slug }) => ({ name: name || null, group: group || null, slug: slug || null }));

/** Bulk "definir grupo": an empty group takes the selected projects out of their groups (`null`). */
export const bulkGroupSchema = z.object({ group: groupField }).transform(({ group }) => ({ group: group || null }));

export const MAX_PREVIEW_HOURS = 168;
export const createPreviewSchema = z
  .object({
    digest: digestField,
    ttlHours: numberInput("Informe as horas").pipe(
      z
        .number()
        .int("Use um número inteiro de horas")
        .min(1, "No mínimo 1 hora")
        .max(MAX_PREVIEW_HOURS, `No máximo ${MAX_PREVIEW_HOURS} horas (7 dias)`),
    ),
    slug: optionalText.pipe(
      z.union([
        z.literal(""),
        z
          .string()
          .regex(PREVIEW_SLUG, "Use de 1 a 40 letras minúsculas, dígitos e hífens")
          .refine((s) => !s.includes("--"), "Sem hífens duplos"),
      ]),
    ),
  })
  .transform(({ digest, ttlHours, slug }) => ({ digest, ttlSeconds: ttlHours * 3600, ...(slug ? { slug } : {}) }));

export const publishSchema = z.object({ digest: digestField, direct: z.boolean().default(false) });

const utf8Bytes = (s: string) => new TextEncoder().encode(s).length;

export const envNameField = z
  .string()
  .trim()
  .regex(ENV_NAME, "Letras maiúsculas, dígitos e _, começando por letra ou _")
  .refine((n) => !isReservedEnvName(n), "Nome reservado pela plataforma");

export const envSetSchema = z
  .object({
    scope: z.enum(["preview", "production", "both"]),
    rows: z
      .array(
        z.object({
          name: envNameField,
          value: z
            .string()
            .refine((v) => !v.includes("\u0000"), "O valor não pode conter NUL")
            .refine((v) => utf8Bytes(v) <= 32 * 1024, "No máximo 32 KiB por valor"),
          /** On by default: a variable is secret unless the operator says otherwise. */
          secret: z.boolean().default(true),
        }),
      )
      .min(1, "Adicione ao menos uma variável")
      .max(64, "No máximo 64 variáveis"),
    apply: z.boolean(),
  })
  .superRefine((value, ctx) => {
    const seen = new Set<string>();
    value.rows.forEach((row, index) => {
      if (seen.has(row.name)) ctx.addIssue({ code: "custom", path: ["rows", index, "name"], message: "Nome repetido" });
      seen.add(row.name);
    });
  });

export const HOSTNAME = /^(?=.{4,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
export const addDomainSchema = z.object({
  hostname: z
    .string()
    .trim()
    .toLowerCase()
    .regex(HOSTNAME, "Nome de host em minúsculas, com ao menos dois rótulos (ex.: www.loja.com.br)"),
  primary: z.boolean().default(false),
});

export const authProviderSchema = z.object({
  provider: z.enum(["google", "github"]),
  clientId: z.string().trim().regex(PRINTABLE(256), "De 1 a 256 caracteres ASCII visíveis, sem espaços"),
  clientSecret: z.string().regex(PRINTABLE(512), "De 1 a 512 caracteres ASCII visíveis, sem espaços"),
  enabled: z.boolean().default(true),
});

export const databaseQuotaSchema = z
  .object({
    quotaMiB: numberInput("Informe a cota").pipe(
      z.number().int("Use MiB inteiros").min(1, "No mínimo 1 MiB").max(10 * 1024, "No máximo 10 GiB"),
    ),
  })
  .transform(({ quotaMiB }) => ({ quotaBytes: quotaMiB * 1024 * 1024 }));

export const logsQuerySchema = z.object({
  target: z.string().min(1),
  tail: numberInput("Informe as linhas").pipe(z.number().int().min(1).max(1000)),
});

/** Typed confirmation: the field must repeat `expected` exactly (the project id on deletion). */
export const confirmTextSchema = (expected: string) =>
  z.object({ confirm: z.string().refine((v) => v === expected, "O texto não confere") });
