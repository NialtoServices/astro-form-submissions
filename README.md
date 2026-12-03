# @nialto-services/astro-form-submissions

Reusable form-submission machinery for server-rendered Astro sites: a route factory with pluggable
**inspectors** (Cloudflare Turnstile, future spam screening) and **dispatchers** (email via Postmark, Discord
webhooks), plus a client `initializeForms` enhancement that upgrades **your own** form markup (`fetch`
submit, status and per-field errors, Turnstile reset). It works for any form (contact, enquiry,
registration, …) — the toolkit assumes no fields and no vocabulary of its own, and ships no markup.

Field sets, copy, and i18n diverge too much per site, so **you own the form markup**. For the email body
you get a choice: a ready-made generic `submissionNotificationTemplates` (declare a field list, no files to
write) or fully site-owned templates when a site wants its own voice. Either way, the package owns the
plumbing around them.

**Upgrading a site?** [CHANGELOG.md](CHANGELOG.md) records every release; each version's **Upgrading** section lists
what a site must do to move to it.

## Contents

- [Quick start](#quick-start)
- [Install](#install)
- [How it works](#how-it-works)
- [The route](#the-route)
- [Guards](#guards)
- [Inspectors](#inspectors)
- [Dispatchers](#dispatchers)
- [File uploads](#file-uploads)
  - [File types](#file-types)
  - [Upload rules](#upload-rules)
  - [File attachments](#file-attachments)
  - [Direct uploads](#direct-uploads)
- [The form (client enhancement)](#the-form-client-enhancement)
- [Styling](#styling)
- [Secrets](#secrets)
- [Worked examples](#worked-examples)
  - [An application form that emails the CV](#an-application-form-that-emails-the-cv)
  - [A quote form with photos and video](#a-quote-form-with-photos-and-video)
- [À la carte and bespoke flows](#à-la-carte-and-bespoke-flows)

## Quick start

Install the package and `zod`:

```bash
pnpm add @nialto-services/astro-form-submissions zod
```

**1. Add an API route** (`src/pages/api/contact.ts`) — a schema, a honeypot, and an email dispatcher
using the ready-made templates:

```ts
import {
  createFormRoute,
  EmailDispatcher,
  HoneypotInspector,
  PostmarkTransport,
  submissionNotificationTemplates
} from '@nialto-services/astro-form-submissions'
import { z } from 'zod'

export const prerender = false

const schema = z.object({
  name: z.string().max(120),
  email: z.email('Please enter a valid email address.').max(200),
  message: z.string().max(5000, 'Message is too long.')
})

export const POST = createFormRoute({
  schema,
  inspectors: [new HoneypotInspector({ fieldName: 'website' })],
  dispatchers: [
    new EmailDispatcher({
      transport: new PostmarkTransport({ token: process.env.POSTMARK_TOKEN! }),
      templates: submissionNotificationTemplates({
        fields: ['name', 'email', 'message'],
        formName: 'Contact form'
      }),
      from: process.env.POSTMARK_FROM!,
      to: process.env.POSTMARK_TO!,
      replyTo: (submission) => submission.email // so replying reaches the sender
    })
  ]
})
```

**2. Write the form** — the package ships no markup, so you own the `<form>` entirely (and style it
with plain scoped CSS). Mark it with the `data-astro-form-*` hooks and enhance it with
`initializeForms`. The honeypot is a hidden input whose `name` matches the `HoneypotInspector`:

```astro
<form data-astro-form action='/api/contact' method='POST'>
  <input type='text' name='website' tabindex='-1' autocomplete='off' hidden />

  <label>
    Name <input name='name' required />
  </label>
  <label>
    Email <input name='email' type='email' required />
  </label>
  <label>
    Message <textarea name='message' required></textarea>
  </label>
  <button type='submit'>Send</button>

  <p
    data-astro-form-status
    data-astro-form-message-sending='Sending…'
    data-astro-form-message-success="Thanks — we'll be in touch."
    data-astro-form-message-generic-error='Something went wrong.'
    data-astro-form-message-network-error='Could not reach the server. Please try again.'></p>
</form>

<script>
  import { initializeForms } from '@nialto-services/astro-form-submissions/form'

  initializeForms()
  document.addEventListener('astro:page-load', initializeForms)
</script>
```

That's a working contact form: submissions are validated, screened for the honeypot, and emailed to
you. It reads secrets from `process.env` (Node-based hosts); on Cloudflare Workers they come from a
request-time binding instead (see [The route](#the-route)). The sections below add Turnstile, Discord,
file uploads, and custom error handling.

## Install

Public package (MIT), published to npm with a prebuilt `dist/` — installs are download-and-unpack,
with no install-time build:

```bash
pnpm add @nialto-services/astro-form-submissions zod
```

`astro` is a peer dependency. Add **`zod`** as a direct dependency
of each site: the toolkit validates through the [Standard Schema](https://standardschema.dev) interface
and never imports Zod itself, so the site brings (and pins) its own. Zod v4 implements Standard Schema
natively; any Standard-Schema-compatible library works, and validation is structural (`~standard`, not
`instanceof`).

> Prefer `import { z } from 'zod'` over borrowing `astro/zod`: pnpm's isolation makes the bundled Zod
> not cleanly importable anyway, your schemas don't shift when Astro bumps its copy, and its planned
> removal of bundled Zod becomes a non-event.

The toolkit uses only web-standard APIs, so it needs no Node compatibility flag on Cloudflare Workers.
`PostmarkTransport` calls Postmark's API with the runtime's own `fetch` rather than an HTTP client
library: Workers refuses request options it does not support, such as the `cache: 'default'` that
axios 1.20 began adding, before the request is sent, so a client in between could break every send.

## How it works

The factory runs, in order: **guards** (before the body is read) → read the form data → **schema**
validation → **inspectors** (in order) → **enrichers** (in order) → **dispatchers** (concurrently, or in
groups run in order). Guards, enrichers, and file uploads are optional — a simple contact form uses only
`schema`, `inspectors`, and `dispatchers`.

<details>
<summary><strong>Which stage does my check go in?</strong></summary>

The five stages aren't distinguished by failure mode (any of them can reject) but by **what they
have** and **what they cost**. Decide in pipeline order — the first stage that can express your check
is usually the right one:

1. **guard** — decidable from the request envelope (headers, IP), and runs **before the body is
   read**. Put anything here that lets you avoid paying to parse a body you'd reject anyway (size cap,
   rate limit, origin/geo gate).
2. **schema** — constructs and validates the one typed submission from the form fields. Field
   presence, formats, length caps, cross-field rules, derived/renamed fields. Failure always rejects.
3. **inspector** — screens an **already-valid** submission; read-only with respect to it (may
   `quarantine` it). Bot verification, spam screening.
4. **enricher** — acquires a resource onto `context.resources` (leaving the submission untouched), with rollback. File uploads.
5. **dispatcher** — delivers (concurrently within a group, groups in order, terminal).

The inspector→enricher split is deliberate: it makes **"screen before you acquire"** structural —
reject bots before spending storage on their uploads. For a fuzzy edge (an async policy check like a
domain blocklist), decide by desired **failure mode**, not by "does it read a field": fail-open →
inspector, fail-closed → enricher (or fold it into the schema).

</details>

## The route

Add one route per form (e.g. `src/pages/api/contact.ts`). The toolkit reads no environment variables
of its own — you pass secrets in as plain values, so **where they come from stays your choice**. On
Node-based hosts (a Node server, Vercel, Netlify, Deno) read them from `process.env` and build the
route once at module scope:

```ts
import {
  createFormRoute,
  DiscordDispatcher,
  EmailDispatcher,
  HoneypotInspector,
  PostmarkTransport,
  TurnstileInspector
} from '@nialto-services/astro-form-submissions'
import { z } from 'zod'
import * as templates from '@/emails/contact'

export const prerender = false

// The submission's shape, required fields, formats, and per-field copy — all declared here. The
// submission type is inferred from this, so inspectors, dispatchers, and templates stay in sync.
const schema = z.object({
  name: z.string().max(120),
  email: z.email('Please enter a valid email address.').max(200),
  message: z.string().max(5000, 'Message is too long.'),
  company: z.string().max(120).optional()
})

export const POST = createFormRoute({
  schema,
  // Override the copy of a toolkit-owned error (here Turnstile's), keyed by its `key`.
  errors: { verification: 'Please prove you are human and try again.' },
  inspectors: [
    new HoneypotInspector({ fieldName: 'website' }),
    new TurnstileInspector({ secretKey: process.env.TURNSTILE_SECRET_KEY! })
  ],
  dispatchers: [
    new EmailDispatcher({
      transport: new PostmarkTransport({ token: process.env.POSTMARK_TOKEN! }),
      templates,
      from: process.env.POSTMARK_FROM!,
      to: process.env.POSTMARK_TO!,
      replyTo: (submission) => submission.email
      // No acceptsQuarantined, so a quarantined (e.g. spam) submission is withheld from this mailbox.
    }),
    new DiscordDispatcher({
      webhookURL: process.env.DISCORD_WEBHOOK_URL!,
      fields: ['email'],
      description: (submission) => submission.message,
      acceptsQuarantined: true // the ops channel still gets pinged about flagged submissions
    })
  ]
})
```

For a typed, adapter-agnostic alternative, Astro's
[`astro:env/server`](https://docs.astro.build/en/guides/environment-variables/) exposes the same
values from a schema you declare once, and resolves them from the right source on every adapter.

<details>
<summary><strong>On Cloudflare Workers</strong></summary>

Cloudflare exposes secrets only on a request-time binding — `cloudflare:workers` doesn't resolve at
module scope, and a module-scope `await import` breaks `astro dev` — so read `env` inside the handler
and build the route lazily on first request. Wrap the build in `defineLazyRoute`, which memoises it (and
retries if a build throws) so you don't hand-write the `let route; route ??= …` singleton. Give it
`{ onError }` to report a build that throws: the build runs before the route's own `onError` exists, so it
is called with `stage: 'build'` and the same reporter serves both. Only the secret source changes;
`schema`, `errors`, `inspectors`, and `dispatchers` are identical to above. `requireEnv` fails the build
with one `MissingEnvError` naming every absent key, so a secret lost in a rotation or a new environment
is named in the logs instead of surfacing as a provider's error or, for Turnstile, as "verification
failed" to every sender:

```ts
import { createFormRoute, defineLazyRoute, requireEnv } from '@nialto-services/astro-form-submissions'

export const POST = defineLazyRoute(
  async () => {
    const { env } = await import('cloudflare:workers')
    const secrets = requireEnv(env, ['TURNSTILE_SECRET_KEY', 'POSTMARK_TOKEN', 'POSTMARK_FROM', 'POSTMARK_TO'])
    return createFormRoute({
      schema,
      inspectors: [
        new HoneypotInspector({ fieldName: 'website' }),
        new TurnstileInspector({ secretKey: secrets.TURNSTILE_SECRET_KEY })
      ]
      // …dispatchers, reading secrets.POSTMARK_TOKEN, secrets.POSTMARK_FROM, …
    })
  },
  { onError: (error) => console.error('Contact form build error:', error) }
)
```

</details>

`schema` is where each site's differences live — the field set, which fields are required, the
formats and length caps, and the per-field copy. The toolkit flattens the form data into a trimmed
object (one value per field name, blank/whitespace dropped, file inputs excluded), and validates it.
The validated output **must be an object** — it becomes, verbatim, the one submission every inspector
and dispatcher then works with (a schema that transforms to a scalar/array/null is a misconfiguration
and fails the request closed). Request and site information is not merged into it; each stage instead
receives a context exposing `requestURL` and `siteURL` (see below). There's no separate submission
type to write — it's inferred from the schema, so it can't drift. When a helper needs the type spelled
out (e.g. `submissionNotificationTemplates<T>` or `FileUploads<T>` below), derive it from the schema
rather than re-declaring it — `type ContactEnquiry = z.infer<typeof schema>` (or the toolkit's
`Submission<typeof schema>`).

Derived and renamed fields are the schema's `.transform()` (e.g. a single `name` from `first_name` +
`last_name`); a validation issue's path still points at the original form field, so per-field errors
attribute correctly even after a transform reshapes the payload.

For per-request needs like localised copy, pass a **factory** instead of a value — it receives the
form data and returns the validator:

```ts
createFormRoute({
  schema: ({ data }) => (data.get('lang') === 'fr' ? frenchSchema : englishSchema)
  // …
})
```

### Errors

Errors are **values, not registry keys**: a `FormError` carries a stable `key`, the `status` to
fail with, and its default copy. There is no central list — every error lives with its raiser:

- the route factory's `ERRORS` hold its own failures — `invalidForm`, `requestTooLarge`, `send`, `unavailable` — plus the
  schema stage's `validationFailed`, surfaced there so the keys sit together;
- shipped components own theirs (e.g. `TurnstileInspector.errors.verification`,
  `FileUploads.errors.fileTooLarge`);
- two more keys, `plainSubmitted` and `plainRetry`, are the lines added when answering a form posted without
  JavaScript (see [Without JavaScript](#without-javascript)).

**File refusals** name the file field and the limit. Each one answers `{ error, fieldErrors: { <input>: … } }`, so
the script marks the input and reports it like a validation failure, and each key's copy can use these
placeholders, filled from the field's limits for the default and for a site's override alike:

| Key             | Raised when                             | Default copy                                                                                            |
| --------------- | --------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| `tooManyFiles`  | more files than `maxFiles`              | `Please attach no more than {maxFiles} files.`, or `Please attach only one file.` when the limit is one |
| `fileTooLarge`  | **one** file over `maxFileBytes`        | `Each file must be {maxFileSize} or smaller.`                                                           |
| `filesTooLarge` | the files together over `maxTotalBytes` | `Your files add up to more than {maxTotalSize}.`                                                        |
| `fileType`      | a file's type is not accepted           | `That file type is not accepted. Please attach {types}.`                                                |
| `fileRequired`  | a `required` file field left empty      | `Please attach a file.`                                                                                 |
| `uploadMissing` | an upload did not finish                | `One of your files didn't finish uploading. Please try again.`                                          |

Every file refusal offers all four placeholders: `{maxFiles}`, `{maxFileSize}` and `{maxTotalSize}` (sizes read like
`10 MB`), and `{types}`, the accepted types' labels once each, such as `JPEG, PNG or PDF` (`a supported file type`
when no accepted matcher has a label). A token with no value is left as written. The file field is the
`FileUploads` `field` (default `file`), or the `input` option of `UploadedFiles` and `createUploadRoute` (default
`file`), which should match the file input's `name`.

**Schema validation** is the exception to "every error is a keyed `FormError`". Per-field messages
come straight from your validator (`z.email('Enter a valid email')` or the library's default) — the
toolkit reads only the issue's message and path, so nothing couples to Zod. The one toolkit-owned key
here is `validationFailed`, the **always-generic, presentation-neutral summary** for a validation
failure of one field or many; the detail lives in `fieldErrors`. Override its copy via
`errors.validationFailed` like any keyed error. See [Presenting errors](#presenting-errors).

The site's `errors` option overrides copy **by key** for the toolkit-owned errors above — one hook
for tone and i18n, whichever component raised the error. It is either a static map, or a **resolver**
for localisation that reads the request:

```ts
// Static: substitute copy per key.
errors: {
  verification: 'Please prove you are human.'
}

// Resolver: localize by reading a `lang` field. Return undefined to keep the default.
errors: (key, _default, { data }) => strings(data?.get('lang')).errors[key]
```

The resolver applies uniformly to every toolkit-owned error (route / Turnstile / uploads /
`validationFailed`) — **not** to your schema's own field messages (localise those inside the schema,
via a factory). One caveat: a refusal that comes before the body is parsed (a rate limit, or a body too large
or malformed to read) reaches the resolver with no `data`, so it falls back to default-locale copy.

### Options

| Option             | Default                | Purpose                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------------ | ---------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `guards`           | `[]`                   | Gates run before the body is parsed; each may pass, quarantine, reject, or drop (see [Guards](#guards)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| `maxBodyBytes`     | 1 MiB + files          | The most request-body bytes the route reads; a larger body is refused with `requestTooLarge` (413). The default adds each `FileUploads` and `FileAttachments` enricher's `maxTotalBytes` (see [Guards](#guards)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| `maxTextBodyBytes` | 64 KiB                 | The most bytes the route reads from a body that isn't multipart, such as an urlencoded form; the file enrichers never widen it (see [Guards](#guards)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| `schema`           | —                      | Required. A Standard Schema validator (or a factory returning one) that validates and shapes the submission.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       |
| `inspectors`       | `[]`                   | Inspections run in order; each may accept, quarantine, drop, or reject (see below).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| `enrichers`        | `[]`                   | Resource acquisition run after inspectors; each provides a resource onto `context.resources` and can roll back (see [Uploads](#file-uploads)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| `dispatchers`      | `[]`                   | Delivery destinations: a flat list runs concurrently; a list of groups runs in order, and a failed required delivery stops later groups. A quarantined submission reaches only those with `acceptsQuarantined`.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| `clientAddress`    | Astro's                | Resolves the client's address for every stage: the rate-limit key, Turnstile's `remoteip`, each context's `clientAddress`. Default: Astro's `context.clientAddress`. See [Trusting the client address](#trusting-the-client-address).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| `errors`           | `{}`                   | Per-site copy overrides by error key (see [Errors](#errors)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| `successURL`       | —                      | Where a form posted without JavaScript goes once it succeeds (a 303): an http(s) URL or a path. Without it, a plain-text confirmation (see [Without JavaScript](#without-javascript)).                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| `onError`          | `defaultErrorReporter` | Called with every failure the route handles itself (a skipped guard or inspector, a rolled-back enricher, a failed delivery, an unexpected throw), and with each refused, dropped or quarantined submission as a `SubmissionVerdictError`. The default writes one **PII-safe line** per call (see [Logs](#logs)): verdicts on `console.warn`, failures on `console.error`, naming the stage, the error class, codes and safe details — never the error's message/object, since provider errors can quote submission data (e.g. a `Reply-To`). Override it to log the full error where your pipeline can hold that PII, or to forward failures to an error tracker; type it as `ErrorReporter`, and call the exported `defaultErrorReporter` from it to keep the default line. A request waits for its calls for up to 5 seconds in all; reports still pending then are abandoned, so a stalled hook never holds the response open. |

### Logs

With no `onError`, the route writes one line per refused, dropped or quarantined submission on
`console.warn`, naming the stage that decided it, a stable code, and the details that explain it. Failures
(an outage, a failed delivery, a bug) go to `console.error`. On Cloudflare Workers both appear in
Workers Logs and `wrangler tail`; under `astro dev`, in the terminal.

```
[astro-form-submissions] inspection rejected: turnstile.hostname-mismatch expected=[example.com] solved=localhost
[astro-form-submissions] inspection dropped: honeypot.filled field=website
[astro-form-submissions] validation rejected: schema.invalid fields=[email]
[astro-form-submissions] guard rejected: rate-limit.exceeded
[astro-form-submissions] enrichment rejected: file-uploads.too-large size=31457280 limit=26214400
```

The toolkit's codes:

| Stage        | Code                                 | Details                                                                                    | Meaning                                                                                                                    |
| ------------ | ------------------------------------ | ------------------------------------------------------------------------------------------ | -------------------------------------------------------------------------------------------------------------------------- |
| `guard`      | `rate-limit.exceeded`                | none                                                                                       | The limiter refused the request. The key is never logged, since it derives from the address.                               |
| `validation` | `request.too-large`                  | `limit`                                                                                    | The body was larger than its limit (`maxBodyBytes`, or `maxTextBodyBytes` when it isn't multipart); reading stopped there. |
| `validation` | `form.unparseable`                   | none                                                                                       | The body wasn't form data.                                                                                                 |
| `validation` | `schema.invalid`                     | `fields`                                                                                   | The schema refused these fields. Only their names are logged, never the messages.                                          |
| `validation` | `schema.no-value`                    | none                                                                                       | The schema returned neither issues nor a value.                                                                            |
| `inspection` | `honeypot.filled`                    | `field`                                                                                    | The honeypot was filled; the sender saw success.                                                                           |
| `inspection` | `turnstile.missing-token`            | `field`                                                                                    | The submission carried no Turnstile token.                                                                                 |
| `inspection` | `turnstile.token-rejected`           | `errorCodes`                                                                               | Siteverify judged the token invalid (expired, reused, forged).                                                             |
| `inspection` | `turnstile.token-too-long`           | `length`, `limit`                                                                          | The token was longer than any Cloudflare issues, so Siteverify wasn't asked.                                               |
| `inspection` | `turnstile.siteverify-failed`        | `failure` (`status`, `unreachable`, `invalid-body`, `operational`), `status`, `errorCodes` | Verification couldn't complete. Also reported as a failure.                                                                |
| `inspection` | `turnstile.hostname-unconfigured`    | none                                                                                       | `verifyHostname` is `[]`, or `true` with no Astro `site`.                                                                  |
| `inspection` | `turnstile.hostname-invalid`         | `entry`                                                                                    | A `verifyHostname` entry isn't a bare hostname.                                                                            |
| `inspection` | `turnstile.hostname-mismatch`        | `expected`, `solved`                                                                       | The token was solved on a hostname outside `verifyHostname`.                                                               |
| `enrichment` | `file-uploads.too-many`              | `count`, `limit`                                                                           | More files than `maxFiles`.                                                                                                |
| `enrichment` | `file-uploads.too-large`             | `size`, `limit`                                                                            | A file over `maxFileBytes`.                                                                                                |
| `enrichment` | `file-uploads.total-too-large`       | `total`, `limit`                                                                           | The files together over `maxTotalBytes`.                                                                                   |
| `enrichment` | `file-uploads.required`              | none                                                                                       | A `required` file field arrived empty.                                                                                     |
| `enrichment` | `file-uploads.type-not-accepted`     | none                                                                                       | A file's bytes matched no accepted type.                                                                                   |
| `enrichment` | `file-uploads.store-failed`          | none                                                                                       | Storing or linking a file failed. Also reported as a failure.                                                              |
| `enrichment` | `file-attachments.too-many`          | `count`, `limit`                                                                           | More files than `maxFiles`.                                                                                                |
| `enrichment` | `file-attachments.too-large`         | `size`, `limit`                                                                            | A file over `maxFileBytes`, which is checked only when the option is given.                                                |
| `enrichment` | `file-attachments.total-too-large`   | `total`, `limit`                                                                           | The files together over `maxTotalBytes`.                                                                                   |
| `enrichment` | `file-attachments.required`          | none                                                                                       | A `required` file field arrived empty.                                                                                     |
| `enrichment` | `file-attachments.type-not-accepted` | none                                                                                       | A file's bytes matched no accepted type.                                                                                   |
| `enrichment` | `uploaded-files.receipt-invalid`     | `count`                                                                                    | Receipts that were tampered with, expired, or not receipts.                                                                |
| `enrichment` | `uploaded-files.receipt-used`        | `count`                                                                                    | Receipts another submission already used. Their files were left alone.                                                     |
| `enrichment` | `uploaded-files.required`            | none                                                                                       | A `required` submission carried no receipts.                                                                               |
| `enrichment` | `uploaded-files.too-many`            | `count`, `limit`                                                                           | More receipts than `maxFiles`.                                                                                             |
| `enrichment` | `uploaded-files.too-large`           | `size`, `limit`                                                                            | An upload over `maxFileBytes`.                                                                                             |
| `enrichment` | `uploaded-files.total-too-large`     | `total`, `limit`                                                                           | The uploads together over `maxTotalBytes`.                                                                                 |
| `enrichment` | `uploaded-files.object-missing`      | none                                                                                       | A receipt's object never arrived in storage.                                                                               |
| `enrichment` | `uploaded-files.size-mismatch`       | `declared`, `stored`                                                                       | The stored object's size differs from its receipt.                                                                         |
| `enrichment` | `uploaded-files.type-not-accepted`   | none                                                                                       | The stored bytes matched no accepted type, or contradict their stored type.                                                |
| `enrichment` | `uploaded-files.read-failed`         | none                                                                                       | The storage failed to read a stored object while its type was checked. Also reported as a failure.                         |
| `enrichment` | `uploaded-files.extension-mismatch`  | none                                                                                       | A file uploaded without an accepted type was named for a different type than its bytes.                                    |
| `enrichment` | `uploaded-files.verify-failed`       | none                                                                                       | Checking or linking a stored object failed. Also reported as a failure.                                                    |
| `enrichment` | `resources.duplicate-key`            | `key`                                                                                      | Two enrichers provided the same resource; a genuine request only ever feeds one.                                           |
| `upload`     | `upload-route.descriptors-invalid`   | none                                                                                       | The upload route's file list wasn't a valid JSON array of descriptors.                                                     |
| `upload`     | `upload-route.too-many`              | `count`, `limit`                                                                           | More declared files than `maxFiles`.                                                                                       |
| `upload`     | `upload-route.too-large`             | `size`, `limit`                                                                            | A declared file over `maxFileBytes`.                                                                                       |
| `upload`     | `upload-route.total-too-large`       | `total`, `limit`                                                                           | The declared files together over `maxTotalBytes`.                                                                          |
| `upload`     | `upload-put.grant-invalid`           | none                                                                                       | A Worker upload's grant was tampered with, expired, or isn't an upload grant.                                              |
| `upload`     | `upload-put.length-missing`          | none                                                                                       | A Worker upload declared no `Content-Length`.                                                                              |
| `upload`     | `upload-put.too-large`               | `declared`, `admitted`                                                                     | A Worker upload declared more bytes than its grant admits.                                                                 |
| `upload`     | `upload-put.size-mismatch`           | `declared`, `admitted`                                                                     | A Worker upload declared fewer bytes than its grant admits.                                                                |
| `upload`     | `upload-put.filename-mismatch`       | none                                                                                       | A Worker upload's filename header is missing or isn't the admitted name.                                                   |
| `upload`     | `upload-put.already-stored`          | none                                                                                       | A Worker upload's grant already stored its file, or a submission has claimed it.                                           |

A line carries codes and details only: never a submitted value, a validation message, a filename, a token
or an address. A guard or inspector of your own can give its verdicts a `code` and `details` too (see
[Guards](#guards)); the default line prints a detail only when its key and value look like identifiers,
numbers or booleans, and prints `unspecified` for a missing or free-text code.

The toolkit's own handled failures arrive as `OperationalError`s, which the default writes on
`console.error` with their code, safe details and the class of any error behind them:

```
[astro-form-submissions] guard error: OperationalError code=rate-limit.limiter-unavailable cause=TypeError
[astro-form-submissions] enrichment error: OperationalError code=storage.delete-failed keys=[1b4e28ba-2fa1-41d2-883f-0016d3cca427]
```

| Stage        | Code                              | Details          | Meaning                                                                                                                                                                                                          |
| ------------ | --------------------------------- | ---------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `guard`      | `rate-limit.no-client-key`        | none             | No client address resolved and no custom `key`, so the limit was skipped for this request. Logged on every such request; see [Trusting the client address](#trusting-the-client-address).                        |
| `guard`      | `rate-limit.limiter-unavailable`  | none             | The limiter threw, so the request went through unthrottled.                                                                                                                                                      |
| `inspection` | `turnstile.siteverify-failed`     | none             | Siteverify was unreachable or answered badly. The submission was refused; its verdict line says how.                                                                                                             |
| `inspection` | `turnstile.hostname-unconfigured` | none             | Hostname verification has no hostname to check against, so every submission is refused. An empty `verifyHostname` is logged once per instance; `true` with no Astro `site`, on every request.                    |
| `inspection` | `turnstile.hostname-invalid`      | none             | A `verifyHostname` entry isn't a bare hostname, so every submission is refused.                                                                                                                                  |
| `unexpected` | `schema.non-object`               | none             | The schema's output wasn't an object; the sender was told the service is unavailable.                                                                                                                            |
| `enrichment` | `signed-link.no-base-url`         | none             | `signedLink` has neither Astro `site` nor `baseURL`, so no submission with files can be sent.                                                                                                                    |
| `enrichment` | `file-link.invalid-url`           | none             | A `link` builder returned something other than an absolute http(s) URL, so the files were rolled back.                                                                                                           |
| `enrichment` | `storage.delete-failed`           | `keys`           | Uploaded objects that couldn't be deleted. Delete them by key, or leave them to the bucket's lifecycle rule.                                                                                                     |
| `enrichment` | `uploaded-files.read-failed`      | `key`            | The storage failed to read the object under `key` while its type was checked, so the submission was refused as unfinished, not as the wrong type.                                                                |
| `delivery`   | `postmark.message-too-large`      | `bytes`, `limit` | The message was over the 10 MB Postmark accepts once its attachments were base64 encoded, so `PostmarkTransport` didn't send it. The delivery failed, and a required email answers the sender with `send` (502). |
| `delivery`   | `email.attach-missing`            | `key`            | An `EmailDispatcher`'s `attach` names a key no enricher provides, so the email wasn't sent. The delivery failed, and a required email answers the sender with `send` (502).                                      |
| `delivery`   | `delivery.links-kept`             | none             | A delivery carrying upload links failed in a way that may have reached the recipient, so the files were kept.                                                                                                    |
| `unexpected` | `quarantine.undeliverable`        | none             | A submission was quarantined, but no dispatcher accepts quarantined submissions, so nothing was delivered.                                                                                                       |

A failed delivery's line says which delivery it was: `required=` always, and `dispatcher=` first when the
dispatcher has a [`name`](#dispatchers). So with two emails sharing one transport, a lost owner notification and a
missed acknowledgement read differently even when neither is named:

```
[astro-form-submissions] delivery error: required=true PostmarkDeliveryError code=10 status=401
[astro-form-submissions] delivery error: dispatcher=acknowledgement required=false PostmarkDeliveryError code=10 status=401
```

`required=` says whether that delivery was required, not whether the submission was lost: when every attempted
delivery fails, the sender gets a 502 even if none was required. A custom `onError` gets the same as
`context.dispatcher`, `{ name, required }`, on a delivery failure, and on the `delivery.links-kept` report that
follows one; reports from other stages carry no `dispatcher`.

A custom `onError` receives each verdict as a `SubmissionVerdictError` carrying `action`, `code` and
`details` exactly as the stage gave them. To keep forwarding only real failures to an error tracker, hand
verdicts to the default reporter:

```ts
import {
  defaultErrorReporter,
  SubmissionVerdictError,
  type ErrorReporter
} from '@nialto-services/astro-form-submissions'

const onError: ErrorReporter = (error, context) => {
  if (error instanceof SubmissionVerdictError) return defaultErrorReporter(error, context)
  Sentry.captureException(error)
}
```

### Migrating a site from its own wrappers

A site written for an earlier release may carry code the route now makes redundant. Once it is on 0.4.0, it can
drop the first two of these, and from 0.5.0 the third:

- **Logging wrappers.** A guard, inspector or enricher that logged its own refusals so a rejected submission could
  be traced. The route reports every refused, dropped or quarantined submission with a reason code and details
  (see [Logs](#logs)), so the default reporter, or your own `onError`, already carries what the wrapper wrote.
- **Body-size guards.** A guard that read `Content-Length`, or a wrapper that measured the body before the route
  saw it. `maxBodyBytes` and `maxTextBodyBytes` cap what the route reads, and a larger body is refused with
  `requestTooLarge` (413), so the guard no longer adds a limit of its own.
- **Transport wrappers that logged which email failed.** A route sending an owner notification and an
  acknowledgement through one `EmailTransport` reported both failures alike, so a site could wrap the transport and
  compare each message's recipient with the owner's address to tell them apart. Each failure's line now says
  whether its delivery was `required`, and names its dispatcher when you give it a `name` (see [Logs](#logs)), so
  the wrapper can go.

## Guards

A guard runs **before the request body is parsed**, so it sees only the request envelope (headers,
URL, client address) — a cheap gate that avoids paying to parse a body it will reject anyway. It
returns the same `Verdict` an inspector does: `{ action: 'accept' }`, `{ action: 'quarantine', reason? }`
(withhold delivery from all but the `acceptsQuarantined` destinations — e.g. a geo or IP-reputation
block that should still reach an ops channel), `{ action: 'reject', error }`, or `{ action: 'drop' }`
(silent success). Any verdict but an accept may also carry `code` (a stable identifier such as
`geo.blocked`) and `details` (a flat record of identifiers, numbers and booleans), which the route reports
so the log says why (see [Logs](#logs)). Never put submission values in `details`. Like an
inspector, a throwing guard **fails open** by default (reported via `onError`, then skipped) so a
broken guard can never block every submission. A guard whose threat model can't tolerate being
skipped on a bug — an origin allowlist, a geo-block — sets `failClosed: true`, and an unexpected
throw then fails the request (`500 unavailable`) instead of being skipped. Keep it off for cheap or
peripheral gates: a transient limiter-backend blip must not `500` every enquiry.

One ships with the package:

- `RateLimitGuard({ limiter, key? })` throttles per request, rejecting `rateLimited` (429). `limiter`
  is anything implementing `RateLimiter` (`{ limit({ key }) → { success } }`), so any backing store
  works. The bundled `InMemoryRateLimiter({ limit, windowSeconds, maxKeys? })` is the batteries-included
  option — a fixed-window counter that needs no external service, but is **per-isolate and
  non-durable**, so it is correct only for local dev or a single long-lived instance (multi-instance/serverless deployments
  need a shared store — a Cloudflare rate-limit binding, Redis, Upstash, or a Durable Object — since
  each isolate otherwise keeps its own counts). It keys by client address by default, grouping an IPv6
  address by its /64 network (a host can send from any address in its /64, so a per-address key would
  never throttle it) and an IPv4-mapped IPv6 address by its IPv4 address. The default key is also scoped
  to the admitting route (`form:192.0.2.1`, `upload:192.0.2.1`), because a
  [direct-upload](#direct-uploads) submission passes the upload route and then the form route: sharing
  one limiter between them counts it once on each, not twice on one. A custom `key` receives the same
  `context.route` (`'form'` or `'upload'`) and can keep the address grouping with the exported
  `rateLimitKeyForAddress(address)`. **Fails open**: a
  limiter outage never blocks a submission (and a Cloudflare binding is simply a no-op under `wrangler
dev`, where `InMemoryRateLimiter` still throttles). With the default key and no resolvable client
  address it also fails open (rather than throttle every address-less caller against one shared bucket),
  logging `rate-limit.no-client-key` for each such request — pass `key` to throttle those on another
  dimension. Its key map is **bounded** — elapsed windows are
  swept, the map is capped at `maxKeys` (default 100k), and a key over 128 characters is stored as a
  fixed-length digest — so a flood of distinct or oversized keys (e.g. spoofed
  addresses) can't grow memory without limit; at the cap the oldest key is evicted, degrading the limit
  gracefully rather than exhausting the isolate.

```ts
// InMemoryRateLimiter is an easy default; swap in a Cloudflare binding (env.CONTACT_LIMITER),
// Redis, Upstash, or a Durable Object for a shared store across instances in production.
guards: [new RateLimitGuard({ limiter: new InMemoryRateLimiter({ limit: 5, windowSeconds: 60 }) })]
```

#### Trusting the client address

The rate-limit key and Turnstile's `remoteip` both use the client address Astro reports, which is only as
trustworthy as the adapter's source for it. On Cloudflare it comes from the edge and can't be spoofed. On
Node, Astro can take it from `X-Forwarded-For`, a header the client can send itself: with
`security.allowedDomains` set, rotating it gives every request a fresh rate-limit bucket, and behind a
proxy without it, every visitor shares the proxy's address. Where that applies, pass the routes a
`clientAddress` resolver that reads only what your own infrastructure vouches for.

Behind reverse proxies of your own, that is `forwardedClientAddress`. Each proxy appends the address it received the
request from to `X-Forwarded-For`, so the client is the entry as many places from the right as there are proxies.
Everything left of it is whatever the client sent: reading the first entry, as a quick resolver might, lets a client
pick a fresh rate-limit bucket for every request.

```ts
import { forwardedClientAddress } from '@nialto-services/astro-form-submissions'

// Behind one reverse proxy (Traefik, Caddy, nginx); a CDN in front of it makes two.
const clientAddress = forwardedClientAddress({ trustedProxies: 1 })

createFormRoute({ schema, clientAddress, guards, inspectors, dispatchers })
createUploadRoute({ schema, clientAddress, guards, inspectors, target, secret })
```

It resolves no address when the header is missing, holds fewer entries than `trustedProxies`, or holds something
other than an IP address where the client should be. It never falls back to the connecting address, which a client
reaching the server directly could choose. With no address the rate limit lets the request through and logs
`rate-limit.no-client-key`, and Turnstile is asked without a `remoteip`, so serve the site only through those
proxies.

The resolver feeds every stage, so the rate limit, Turnstile and your own guards agree on one address. For any
other setup, a `ClientAddressResolver` is a function from the Astro context to an address.

**The route caps the body it reads.** `maxBodyBytes` (default 1 MiB, plus each `FileUploads` and `FileAttachments`
enricher's `maxTotalBytes`) bounds what the route parses after the guards have run: a declared `Content-Length` over it
is refused with `requestTooLarge` (413) before a byte is read, and a body that runs past it is cut off there,
so the route never reads more than the limit however the length was declared. Parsing then holds roughly two
to three times what it read, while the raw body and the parsed parts are both in memory. Raise the limit for an
enricher of your own that reads files from the body. A body that isn't multipart, such as an urlencoded form,
can't carry files, so it is held to `maxTextBodyBytes` (default 64 KiB) instead: on Node, parsing a crafted
urlencoded body slows quadratically with its size, and takes seconds at 1 MiB.

Set a ceiling at your host's edge as well (a Cloudflare request-body limit or WAF rule, an Nginx
`client_max_body_size`): the route stops reading, but the bytes keep crossing the network until the connection
closes. **A route that accepts files through `FileUploads` must set one.** At its default 50 MiB of files, a
single submission can need over 100 MB while it is parsed, close to a Cloudflare Worker's 128 MB. On Workers,
prefer [direct uploads](#direct-uploads) for large files, or keep `maxTotalBytes` to a few MiB.

## Inspectors

An inspector inspects the submission before delivery and returns a `Verdict` — one of:

- **accept** (`{ action: 'accept' }`) — continue; on full acceptance the submission delivers to every
  dispatcher.
- **quarantine** (`{ action: 'quarantine', reason? }`) — the sender still sees success, but delivery is
  **withheld from every dispatcher except those that opt in via `acceptsQuarantined`** (an ops channel,
  say). This is the safe, self-executing spam mechanism: a screener flags a submission and the routing
  happens automatically — customer-facing dispatchers default to `acceptsQuarantined: false`, so spam
  never reaches them by construction. The verdict is **non-terminal** (later inspectors still run), and
  an optional `reason` accumulates across stages into `context.quarantineReasons`. A later `drop` or
  `reject` still short-circuits and wins.
- **drop** (`{ action: 'drop' }`) — silent stop; the sender sees success but nothing is delivered
  (e.g. a honeypot or hard blocklist — never tip off a spammer).
- **reject** (`{ action: 'reject', error: formError('verification', 400, '…') }`) — hard stop; the sender
  sees the error's copy and status (copy overridable per-site via `errors[key]`).

Any verdict but an accept may also carry `code` and `details`, which the route reports so the log says
why (see [Logs](#logs)). An enricher's `{ reject }` result takes the same two fields. Never put submission
values in `details`.

An inspector that **throws** is treated as unexpected: it's reported via `onError` and skipped
(fail-open) by default, so a flaky inspector can never reject every submission. An inspector that must
fail closed on its _own expected_ failures — like `TurnstileInspector` — catches them and returns
`{ reject }`. One whose threat model can't tolerate being skipped on a _bug_ sets `failClosed: true`,
so an unexpected throw fails the request (`500 unavailable`) rather than silently skipping the check.
`TurnstileInspector` sets it, since an anti-bot check must never wave a submission through unverified.

<details>
<summary><strong>Design note: failure modes by stage</strong></summary>

> **Failure-mode by stage.** Screening stages (guards, inspectors) default **open** with `failClosed`
> to opt in; effectful stages (enrichers, dispatchers) default **closed** with their own opt-outs
> (`acceptsQuarantined`, non-`required`). The default tracks the stage family; the flag lets you override
> for your threat model.

</details>

Two inspectors ship with the package:

- `HoneypotInspector` silently drops submissions whose honeypot field is filled. `fieldName` is
  required and must match the `name` of the honeypot `<input>` you render in your form — pick a name a bot will fill
  but the site never legitimately collects (there is no safe default: `website` could be a real
  field on some forms). Place it **first** in `inspectors` so bots are dropped before more expensive
  inspectors run.
- `TurnstileInspector` verifies a Cloudflare Turnstile token server-side. **Optional hostname
  binding** via `verifyHostname` additionally rejects tokens solved on an untrusted host —
  defence-in-depth against replay from the public sitekey, on top of the allowed-domains you set on
  the widget in the Turnstile dashboard (that dashboard config is the primary control, and is what
  lets the widget render on each origin in the first place). `verifyHostname` takes:

  - `false` / omitted (**default**) — off.
  - `true` — verify against Astro's `site`.
  - a hostname **string** — verify against exactly that host. A comma-separated string is a list: each entry is
    trimmed and blanks are dropped, so an environment variable can be passed straight through
    (`verifyHostname: env.TURNSTILE_HOSTNAMES`). A blank or unset variable leaves no entries, which means **off**,
    as `false` does.
  - a **`string[]`** — accept a token solved on any listed host, so a site reachable on more than one
    origin works. A literal `[]` is a closed allowlist that rejects everything (reported once).

  ```ts
  new TurnstileInspector({
    secretKey: process.env.TURNSTILE_SECRET_KEY!,
    verifyHostname: ['example.com', 'staging.example.com'] // production + a preview/staging origin
  })
  ```

  Add each such host to the widget's allowed domains too, or the widget won't solve there. Binding
  never falls back to the request-derived host (which a spoofed `Host` header can influence on some
  adapters) — with it enabled and no trusted hostname available (or an invalid one), every submission
  is rejected and the misconfiguration reported via `onError`. Operational failures (Cloudflare
  outage, rotated/invalid secret, contract change) are also reported via `onError` with
  `stage: 'inspection'` while senders still see the generic rejection, so a total form outage is
  diagnosable from logs. Expected token invalidity stays silent.

  **Visitor IP (sent by default).** `sendRemoteIP` **defaults to `true`**, so whenever Astro exposes a
  client address the inspector forwards it to Cloudflare Siteverify as `remoteip` — it sharpens bot
  detection. This is a personal-data transfer to a third party that happens **unless you opt out**: set
  `sendRemoteIP: false` to withhold it (Siteverify still verifies the token without it). Make it a
  conscious choice — record a lawful basis for the transfer, or turn it off.

A future spam screener is just an inspector returning `{ action: 'quarantine', reason: 'casino' }` — the route needs no changes, and flagged submissions are withheld from every customer-facing dispatcher automatically.

Writing your own inspector? Never hardcode which submission fields it reads — field names are
site-specific. Take them as options and read `context.submission[name]` (or `context.data` for the
raw form): a single-field check mirrors `HoneypotInspector`'s required `fieldName`, and a multi-field
analyser (e.g. a spam scorer) takes a required `fields: (keyof E & string)[]` option with no default.
The only sanctioned built-in defaults are protocol-level, not business fields — `TurnstileInspector`'s
`cf-turnstile-response` token and `FileUploads`' `'file'`.

A field that exists only for the inspector, such as a token or a trap field, belongs in its `controlFields`.
The route then leaves it out of what the schema validates, so a schema that keeps undeclared fields can't
carry it into the submission and on to an email; the inspector still reads it from `context.data`. The
Turnstile token and the honeypot field are handled this way already, so leave them out of the schema: one
that requires the token refuses every submission.

## Dispatchers

A dispatcher is a delivery destination. A flat list of dispatchers runs concurrently; see
[Dispatch groups](#dispatch-groups) to order them. A `dispatch` call that
**resolves counts as a delivery** and a throw as a failure — there is no "resolved but skipped" state,
so never early-`return` to skip; a quarantined submission is withheld by the route (see
`acceptsQuarantined` below) before `dispatch` is called. Each carries these knobs:

Every dispatcher callback receives `(submission, context)`. The submission is exactly the schema's
validated output — nothing is merged onto it. The **context** carries the request/site information
each stage's context exposes: `quarantined` (whether an inspector/guard flagged this submission — you
only see it here if this dispatcher opted in) and `quarantineReasons` (the accumulated reasons, empty
when not quarantined), plus two raw URLs — `requestURL` (the current request's URL, always present,
whose host a proxy or client can influence) and `siteURL` (Astro's configured `site`, the **trusted
origin**, or `undefined` when unset). Derive whatever you need and pick your own trust/fallback — the
built-in templates show the trusted `context.siteURL`'s host and leave it out when `site` is unset, since
`requestURL`'s host can come from a header the sender sets.

- **`name`** — a short identifier a failed delivery is reported under, such as `owner-notification`,
  `acknowledgement` or `team-chat` (see [Logs](#logs)). Optional; up to 64 letters, digits, `_`, `.`, `:` or `-`,
  and unique within the route, which refuses anything else when it's built. Without one, a failure is told apart
  by whether it was `required`.

- **`acceptsQuarantined`** — whether this destination receives quarantined submissions. **Default
  `false`**, so the pipeline is safe by construction: a submission an inspector quarantines (e.g. spam)
  reaches a destination only by explicit opt-in. Customer-facing dispatchers leave it unset and never
  receive junk; set it `true` on an internal/ops destination (owner notification, ops Discord) that
  should still see flagged submissions — where it can surface `context.quarantineReasons`:

  ```ts
  new EmailDispatcher({ … })   // acceptsQuarantined defaults false → client never receives junk
  new DiscordDispatcher({
    …,
    acceptsQuarantined: true,   // the ops channel still pings on flagged submissions
    title: (_submission, context) =>
      context.quarantined ? `Blocked (${context.quarantineReasons.join(', ')})` : 'New submission'
  })
  ```

- **`required`** — marks the dispatcher load-bearing: if its delivery throws, the sender gets a 502 and
  can retry, even when other dispatchers succeeded. Non-required dispatcher failures are logged via `onError`
  and the sender still sees success — **unless every attempted delivery failed**, in which case the
  route returns a 502 regardless of `required` (a total outage must never report "sent").
  Quarantine skips don't count as failures, so a submission withheld from every destination (e.g.
  spam with no ops channel) still gets its silent 200 — and the route logs a `quarantine.undeliverable`
  failure (stage `unexpected`) so a quarantine that reaches nothing is diagnosable rather than a silent
  black hole. Defaults:
  `EmailDispatcher` **required**, `DiscordDispatcher` **best-effort**. A Discord-only site flips the default:

  ```ts
  dispatchers: [new DiscordDispatcher({ webhookURL, fields: ['email'], required: true })]
  ```

- **`exposesResources`** — whether this delivery carries the enrichers' acquired resources (uploaded-file
  links) to a recipient who then needs them to persist. It decides upload rollback: files are kept when
  an exposing delivery succeeds (deleting them would leave dead links) and rolled back when none does.
  An exposing delivery whose outcome is unknown (its destination timed out, couldn't be reached, or sat behind
  a gateway that answered 502 or 504; a `DestinationUnreachableError`) may still have landed, so it keeps the files too and reports that it
  did; the submission still fails, and a retry uploads afresh.
  For `EmailDispatcher` this **derives from the templates**: the built-in
  `submissionNotificationTemplates` / `submissionAcknowledgementTemplates` mark themselves as exposing
  resources exactly when you give them an `attachments` field to render — so a plain acknowledgement with
  no `attachments` is `false` and never orphans files, while a notification that lists uploads is `true`,
  and you rarely set the flag by hand. `DiscordDispatcher` defaults **false** (an internal ping). So a
  failed attachment email whose Discord sibling succeeded still rolls the files back rather than orphaning
  them. The explicit flag remains the override — set it for hand-written templates (which default to
  `true`) that omit the links, or for a Discord embed that itself links the uploads
  (`exposesResources: true`). Resolution is explicit option → template marker → `true`.

- **`deliverWhen`** — a per-submission opt-out `(submission, context) => boolean`. Return `false` and
  the route skips this destination for that submission — a no-op like a quarantine skip: **neither a
  delivery nor a failure**, so it never counts toward the "every attempted delivery failed → 502" rule
  and never marks resources exposed. Omitted ⇒ always deliver. Use it for conditional delivery — e.g. an
  acknowledgement email only when the sender left an address (the `to` resolver still needs to yield a
  string, so pair it with a `?? ''` fallback rather than a non-null assertion):

  ```ts
  new EmailDispatcher({
    templates: acknowledgementTemplates,
    to: (submission) => submission.email ?? '', // dead branch — deliverWhen gates it
    deliverWhen: (submission) => Boolean(submission.email),
    required: false
  })
  ```

### Dispatch groups

Pass a list of groups instead of a flat list when one delivery depends on another. Dispatchers within a
group run concurrently; each group starts once the previous one has settled. If a `required` delivery
fails, no later group runs, and the sender gets the 502.

```ts
dispatchers: [
  [ownerNotification, operatorPing], // together
  [acknowledgement] // only once the owner notification has been delivered
]
```

Only a failed `required` delivery stops the sequence. A best-effort failure, or a destination skipped by
quarantine or `deliverWhen`, lets the next group run. The other rules count across every group: a
`required` failure or a total failure returns 502, uploads roll back unless an exposing delivery
succeeded, and a quarantine that no group accepts is reported. A flat list is a single group, so it
behaves exactly as it always has. Mixing the two shapes is a type error, and a `TypeError` when the route
is built.

Put a destination beside the delivery it should not depend on. Above, the operator ping shares the first
group, so it still fires when the owner notification fails: often the moment it matters most.

A 502 invites the sender to retry, and a retry runs the whole pipeline again. Everything that delivered
the first time delivers again, so a retry after a failed owner notification repeats the operator ping,
though it never repeats an acknowledgement. Make later groups best-effort (`required: false`, which
`EmailDispatcher` does not default to): a required failure in a later group returns a 502 after the
earlier groups have delivered, and the retry sends those deliveries twice. A flat list has the same
trade-off across all of its dispatchers.

### Email

`EmailDispatcher` owns everything email-generic — your `templates` (`subject`/`text`/`html`),
rendering, addressing (`from`/`to`/`replyTo`), and delivery policy — and delegates the wire call to an
`EmailTransport`. `PostmarkTransport` is the bundled provider (`{ token, messageStream?, timeoutSeconds? }`),
and a message Postmark refuses rejects with a `PostmarkDeliveryError` carrying the HTTP `status` and
Postmark's own `errorCode` and message;
adding Resend/SES later means implementing `EmailTransport` (~10 lines of API mapping) while templates
and addressing stay put.

**Addresses live on the dispatcher, not the templates** (the templates only render content). `from`
and `to` are each a fixed string **or** a `(submission) => string` resolver; `replyTo` is the same but
may resolve to `undefined` to omit the header — e.g. `replyTo: (submission) => submission.email` routes
replies to the sender. A `to` resolver is also what lets a second dispatcher address the sender to
acknowledge them (see [Acknowledging the sender](#acknowledging-the-sender)).

A fixed `to` string can list several of the site's own inboxes, comma-separated, so one environment variable
can hold them all (`to: env.FORM_TO`, set to `bob@example.com, alice@example.com`). Only a resolver is held
to a single address, since that's how a sender's input reaches it, so pass the variable's value rather than
wrapping it in a function.

#### Templates

`templates` is three functions (`subject`/`text`/`html`), with three ways to produce them — quickest first.

**Quick compose** — for the standard "here's what they submitted" email, declare the field list
(same spec as the Discord `fields`: bare keys humanise, empties drop) and skip template files
entirely:

```ts
templates: submissionNotificationTemplates<ContactEnquiry>({
  fields: ['name', 'email', 'phone', 'company', 'message'], // a free-text field is just a field
  formName: 'Contact form', // the email's title; also appears in the subject and preview
  brandName: 'Example Ltd' // optional wordmark above the card (replyTo/from/to live on the EmailDispatcher)
  // subject: 'New enquiry from {{name}}'  — default mentions formName and Astro `site`'s host (left out without it)
  // submittedAt: (submission, context) => …  — meta-line timestamp; defaults to the submission's arrival time (stamped once per request and shared by every stage, so all emails for one submission agree), formatted in UTC
  // attachments: 'files'  — renders the FileLink[] a FileUploads enricher exposed on context.resources.files (needs <ContactEnquiry, 'files'>)
  // copy: { … }  — override the template's fixed UI copy (see "Translating the copy" below)
})
```

There's no special "message" field — list a textarea key (`message`, `requirements`, …) in `fields`
like any other; values render with their line breaks preserved. The HTML version is a
self-contained, dark-mode-aware, Outlook-safe document; the text version mirrors it. Their sources are
`submission-notification.html.mustache` / `.txt.mustache` in the repository's
[`templates/`](https://github.com/NialtoServices/astro-form-submissions/tree/main/templates) folder,
a starting point for writing your own; the published package carries them compiled in, not as files.

**Translating the copy.** Both built-in templates (this one and the acknowledgement below) take a
`copy` option that overrides their fixed UI text — the eyebrow, title (`heading`), footer note, and
the `Attachments` label — so a localised site reuses the **same HTML shell** in another
language. The footer links the site URL (`https://example.com/`) on its own line beneath the note, with
no label to translate. The dynamic content (fields, subject, and the acknowledgement's `greeting`/`message`) is
already yours; `copy` covers the chrome:

```ts
copy: {
  heading: 'Nouveau message',
  footerText: 'Ceci est une notification automatique.',
  attachmentsLabel: 'Pièces jointes'
}
```

**Site-owned copy** — write the copy in Rails-mailer-style files
(`<name>.html.mustache` / `<name>.txt.mustache`) and let the bundled Mustache producer
build them:

```ts
import { mustacheTemplates } from '@nialto-services/astro-form-submissions'
import htmlSource from './contact-mailer.html.mustache?raw'
import textSource from './contact-mailer.txt.mustache?raw'

export const templates = mustacheTemplates<ContactEnquiry>({
  subject: 'New enquiry from {{name}} via {{siteHost}}',
  html: htmlSource,
  text: textSource,
  // The submission carries no site host; surface one from the context for the template.
  view: (submission, context) => ({ ...submission, siteHost: context.siteURL?.hostname })
})
```

Vite's `?raw` inlines the files as strings at build time, so nothing touches the filesystem at
runtime. `{{value}}` is HTML-escaped in the `html` source but left raw in `subject`/`text` (they
aren't HTML documents); `{{{value}}}` passes trusted markup through; `{{#field}}…{{/field}}`
sections render optional fields without leaving blank lines. Mustache is logic-less by design —
computed presentation values (like the site host above) go through the optional `view` transform,
which also receives the dispatch context, not the template — and
interpreted (no `eval`), so it runs even on restricted runtimes like `workerd` (Cloudflare Workers)
and other edge runtimes, where compiling engines (Handlebars, EJS) can't.

**Any other engine** — implement the three `EmailTemplates` functions with it (JSX via
`preact-render-to-string`, whatever suits the site) — the dispatcher never knows the difference.

#### Attaching files

`attach` names the `context.resources` key whose files the email carries inside it, usually the `attachTo` of a
[`FileAttachments`](#file-attachments) enricher. Each file reaches the transport as an `EmailAttachment`
(`filename`, `contentType` and `content`, the bytes) on `EmailMessage.attachments`, with the cleaned name and the
type its bytes matched. Without `attach`, or when the form posted no file, the message has no `attachments` at all.
A custom `EmailTransport` must send `message.attachments`; one that ignores them delivers the email without the files.

```ts
enrichers: [new FileAttachments<Application, 'cv'>({ field: 'cv', accept: [FILE_TYPES.pdf], attachTo: 'cv' })],
dispatchers: [
  new EmailDispatcher({
    transport,
    templates: submissionNotificationTemplates<Application>({ fields: ['name', 'email', 'jobId'] }),
    from: 'site@example.com',
    to: (submission) => trackingAddressFor(submission.jobId), // looked up on the server
    attach: 'cv'
  })
]
```

The key is checked when the route compiles, as the templates' `attachments` key is, for a dispatcher declared
separately from the route: naming a key no enricher provides, or one that holds `FileUploads` links rather than
attachable files, fails to type-check, and so does a `FileAttachments` key given to the templates' `attachments`.
A dispatcher written inline in `dispatchers` isn't checked that way, so a key nothing provides fails the delivery
with `email.attach-missing` instead, and nothing is sent. One email can attach one key and link another.

> **Never attach to an address the sender typed.** A `to` that returns `submission.email` sends the files wherever
> the sender points it, from your verified sender, which makes the form a relay for any file it accepts. The
> package can't refuse this, since a legitimate recipient is often resolved too (a tracking address looked up from
> a job id on the server, say). Attach only for the site's own inboxes and addresses your server chooses, and keep
> the acknowledgement free of both attachments and links (see [Acknowledging the sender](#acknowledging-the-sender)).

Attaching doesn't change `exposesResources`: the files are held in memory and never stored, so there is nothing
to keep or roll back for them, and the flag still follows the links the templates render. Quarantine works as it
does for any delivery: a quarantined submission's files reach only dispatchers with `acceptsQuarantined`.

`PostmarkTransport` sends each attachment as Postmark's `Name`, base64 `Content` and `ContentType`. Postmark accepts
at most 10 MB for the whole message, **measured after base64**, which makes a file about a third larger. So that a
message stays within it, `FileAttachments` defaults to a 5 MB total; raise `maxTotalBytes` only as far as the encoded
files and the message's text still fit under 10,000,000 bytes (`POSTMARK_MAX_MESSAGE_BYTES`, the smaller reading
of "10 MB"). The transport checks the size itself before sending: an oversized message is refused without calling
Postmark, logged as `postmark.message-too-large` (see [Logs](#logs)), and fails the delivery like any other, so a
required email answers the sender with `send` (502). Postmark also rejects files by extension (`exe`, `bat`, `vbs`
and similar); none collides with an accepted type, because a stored name ends in the extension of the type its
bytes matched, as it does for every built-in type (a matcher of your own that declares no `extensions` gives no such
guarantee).

#### Acknowledging the sender

To email the person who submitted — a "thanks, we got it" confirmation — add a **second**
`EmailDispatcher` addressed to them. `submissionAcknowledgementTemplates` is the ready-made
counterpart to `submissionNotificationTemplates`: a warm confirmation, optionally with a copy of what
they sent.

> **The address is whatever the sender typed.** Nothing verifies it, so an acknowledgement goes wherever
> an attacker points it, from your verified sender. Keep it inert:
>
> - **Protect the route first** with [Turnstile](#extras-honeypot-and-turnstile) and a
>   [rate-limit guard](#guards). Without them, the form is a free relay.
> - **Don't copy back free text.** A `message` field, or the sender's name in the `greeting` or the
>   `subject` (`'Thanks {{name}}'`), lets an attacker write the email, and inbox lists show the subject
>   first; HTML is escaped, but mail clients still link bare URLs. Copy back only fields your schema
>   constrains (a choice, a date), or none.
> - **Leave `attachments` and `attach` unset.** The first would send links to files the poster uploaded,
>   served from your domain; the second would send the files themselves.
>
> A `to` or `replyTo` function must return one plain address: `ada@example.com`, or a name and an address,
> `Ada Lovelace <ada@example.com>`. The address has one `@`, a dotted domain with no empty part, and no spaces or any of
> `" ( ) , : ; < > @ [ \ ]`; the name has none of those characters either (spaces are fine) unless it's in double quotes
> with no `"` or `\` inside (`"Lovelace, Ada" <ada@example.com>`). Control characters (U+2028 and U+2029 included),
> whitespace other than a plain space, compatibility characters such as a fullwidth comma, and `=?` are refused
> anywhere. Anything else throws an `EmailRecipientError`, so one submission can't fan out to many recipients or add
> headers of its own; for another shape, pass a fixed string. Control characters in a rendered subject, or in what a
> `from` function returns, become spaces for the same reason.
>
> Never put a name the sender typed into `to` or `replyTo`, as in `` `${submission.name} <${submission.email}>` ``.
> An ideographic space, common in Japanese names, and half-width katakana are refused, so the email fails for those
> people on every submission, and every retry fails the same way. Return the bare address
> (`to: (submission) => submission.email`).

```ts
new EmailDispatcher({
  transport: new PostmarkTransport({ token: process.env.POSTMARK_TOKEN! }),
  templates: submissionAcknowledgementTemplates<ContactEnquiry>({
    // fields: omitted, so nothing the sender typed is copied back (see the warning above)
    formName: 'Contact form',
    greeting: () => 'Hello,', // optional; avoid interpolating free text such as the sender's name
    message: "Thanks — we'll reply within one working day.", // optional; overrides the default line
    contact: { email: 'support@example.com', address: '1 High St, London' } // optional in-card contact details
  }),
  from: process.env.POSTMARK_FROM!,
  to: (submission) => submission.email, // ← the sender (schema-validated), via the `to` resolver
  replyTo: () => process.env.SUPPORT_EMAIL!, // so a reply reaches you, not a no-reply address
  required: false // a failed courtesy email must not fail the submission
  // acceptsQuarantined is omitted, so it defaults false — a flagged spam submission is never acknowledged.
  // exposesResources is derived automatically: no `attachments` field here, so it defaults to false
})
```

Put it in a group after your inbox notification (see [Dispatch groups](#dispatch-groups)), so a sender
is never thanked for a submission that failed to reach you.
Two knobs matter here: `to` is a resolver so it reaches the sender (see [Email](#email)), and
`required: false` keeps a bounced courtesy email from failing an otherwise-delivered submission. The
copy is translatable via the same `copy` option shown above; `greeting` and `message` cover the body.

`fields` is **optional** here (unlike the notification): omit it for a bare "thanks" — the copied-back
submission block and its divider vanish, leaving just your `message`. `contact` adds a contact block
in the card (`email` as a `mailto:` link, `phone`, `address`) — each line omitted unless given, so the
whole block stays absent by default.

### Discord

`DiscordDispatcher` posts each submission to a webhook (`webhookURL`) as an embed. **`fields` is required** — the
field set differs per site, so the dispatcher never guesses which fields exist; you declare which
appear and in what order. Three forms, from simplest to most flexible (pass `[]` for a
title-and-description-only embed):

```ts
// 1. Bare submission keys. Label is humanised (`preferredTime` → "Preferred Time"),
//    inline by default, and a field is dropped when its value is empty/absent.
fields: ['email', 'phone', 'company']

// 2. Specs — override the label, compute a value (with the context), or make a field full-width.
fields: [
  'email',
  { key: 'enquiryType', label: 'Type' },
  { label: 'Full name', value: (submission) => submission.name, inline: false }
]

// 3. A builder function, for anything the above can't express.
fields: (submission, context) => [{ name: 'Site', value: context.siteURL?.hostname ?? '' }]
```

`title`, `description`, and every field `value` receive `(submission, context)`, so notifications
can surface the quarantine disposition (`context.quarantined` / `context.quarantineReasons`) or
request/site info however the site likes. Embed limits (title/field/total lengths, field count) are
clamped automatically so an oversize submission can never make Discord reject the notification.

Discord renders embed text as markdown, so values resolved from keys and specs are escaped to show exactly
as typed: a submission can't add bold text, headings, masked links (`[Verify payment](https://…)`) or
mentions to your channel. A bare URL is left as typed, so it still links. Pass `escapeMarkdown: false` only when every such value is markdown you wrote. A
`title`, `description` or `fields` builder is posted as given, so wrap any submission text it includes in
the exported `escapeDiscordMarkdown`.

Messages post under the name and avatar set on the webhook. To post under others without changing the webhook, pass
`username` (1 to 80 characters, without `clyde` or `discord`, which Discord refuses) and `avatarURL` (an absolute
http(s) URL of the image). A value Discord would refuse throws when the dispatcher is constructed rather than failing
every send.

## File uploads

A form takes files by adding a file input to your form — `<input type="file" name="file"
multiple />`. The enhancement already submits multipart, and the route already receives the files;
what's left is to store them and expose download links to the dispatchers. That's an **enricher**: it
runs after the inspectors (so an unverified/bot caller never triggers an upload), validates the
files, moves them to storage, and exposes the resulting links on `context.resources` — with
**rollback**, so files no delivery sent are deleted rather than orphaned (`exposesResources` under
[Dispatchers](#dispatchers) gives the rule).

> **Pick the storage by runtime.** Two `FileStorage` adapters ship, and they store identical objects, so
> they can share a bucket, a prefix and its lifecycle rule:
>
> - **`R2Storage`**, inside a Cloudflare Worker, through the bucket binding. The examples below use it;
>   `env` is the request-time binding from [The route](#the-route)'s Cloudflare note.
> - **`S3Storage`**, anywhere else (a Node server, say), through the bucket's S3 API with an API token. For R2
>   that's the same bucket and token `R2PresignedUploadTarget` uses.
>
> Both implement everything [Direct uploads](#direct-uploads) need (`peek`, `readRange`, `claim`, and `putStream`
> behind `WorkerUploadTarget`). For `S3Storage`, the store must also refuse a write carrying `If-None-Match: *`
> over an existing object, as R2, AWS S3 and current MinIO do. Receipts are single-use only because of it, and a
> store that overwrites instead lets one receipt serve any number of submissions without an error. The package's
> `tests/storage/s3-server.test.ts` checks a store for it (see `tests/README.md`). `FileStorage` is a small `put`/`get`/`delete` interface, so another backend is
> one adapter away.

```ts
// On Node: R2 through its S3 API, with the credentials from process.env
const r2 = requireEnv(process.env, ['R2_ACCOUNT_ID', 'UPLOADS_BUCKET_NAME', 'R2_ACCESS_KEY_ID', 'R2_SECRET_ACCESS_KEY'])
const storage = new S3Storage({
  endpoint: `https://${r2.R2_ACCOUNT_ID}.r2.cloudflarestorage.com`,
  region: 'auto', // R2's; an AWS S3 bucket takes its own region
  bucket: r2.UPLOADS_BUCKET_NAME,
  accessKeyId: r2.R2_ACCESS_KEY_ID,
  secretAccessKey: r2.R2_SECRET_ACCESS_KEY,
  prefix: 'uploads/'
})
```

Because the objects are identical, a site moving off Workers can swap `R2Storage` for `S3Storage` with uploads in
flight and links already emailed, filenames included.

```ts
import { ALL_TYPES, createFormRoute, EmailDispatcher, FileUploads, R2Storage, signedLink, submissionNotificationTemplates } from '@nialto-services/astro-form-submissions'

// …inside the route config…
enrichers: [
  new FileUploads<Enquiry>({
    storage: new R2Storage({ bucket: env.UPLOADS_BUCKET, prefix: 'uploads/' }),
    maxFiles: 5,
    maxFileBytes: 10 * 1024 * 1024,
    accept: ALL_TYPES,                                   // magic-byte allow-list; see File types for the groups
    link: signedLink({ secret: env.UPLOADS_LINK_SECRET, ttlSeconds: 7 * 24 * 60 * 60 }),
    attachTo: 'files'                                    // the `context.resources` key the links land on
  })
],
dispatchers: [
  new EmailDispatcher({ …, templates: submissionNotificationTemplates<Enquiry, 'files'>({ …, attachments: 'files' }) })
]
```

The enricher does **not** mutate the submission — the submission stays exactly the schema's validated
input. The resolved `FileLink[]` is exposed to the dispatchers on **`context.resources[attachTo]`**
(here `context.resources.files`), and a dispatcher declares it needs that resource by naming the key
(the email templates' `attachments: 'files'`). The route type-checks the two against each other: an
email that reads `files` only compiles when some enricher provides `files`. Because naming the resource
key needs a second type argument, pass both to the template builder — `submissionNotificationTemplates<Enquiry, 'files'>`
— when the submission type is explicit (giving only `<Enquiry>` leaves the key at its `never` default).

**Keep the limits in one place.** The file input's `accept`, the limits the form script checks before sending,
and the hint beside the field must agree with the server's `maxFiles`, `maxFileBytes` and `maxTotalBytes`. Declare
them once in a module both import, with [`uploadRules`](#upload-rules), rather than re-typing the numbers in the
endpoint and the component, where they drift. The package also exports the enricher's own defaults
(`DEFAULT_MAX_FILES`, `DEFAULT_MAX_FILE_BYTES`, `DEFAULT_MAX_TOTAL_BYTES`) if you want to reference them.

Files are **content-sniffed by magic bytes** (never the client MIME), and a file whose name doesn't end
in its checked type's extension has it appended, so `invoice.js` that is really a GIF is stored and linked as
`invoice.js.gif` and opens as an image when saved. Control characters and bidirectional text controls that
can disguise a name are removed, as are trailing dots and spaces, which Windows drops when saving. A matcher of your own needs an
`extensions` list for this; without one, names are kept as given. Validation failures return `tooManyFiles` / `fileTooLarge` / `filesTooLarge` / `fileType` (see [Errors](#errors)), and `required: true` refuses an empty field with `fileRequired`. The links are
signed, tamper-proof, and non-guessable — serve them from a companion route (`defineLazyRoute` handles
the Cloudflare request-time binding, as for the form route):

```ts
// src/pages/files/[token].ts
export const GET = defineLazyRoute(async () => {
  const { env } = await import('cloudflare:workers')
  return createFileRoute({
    storage: new R2Storage({ bucket: env.UPLOADS_BUCKET, prefix: 'uploads/' }),
    secret: env.UPLOADS_LINK_SECRET
  })
})
```

`createFileRoute` verifies the token (404 on a bad or **expired** one, 410 once the object is gone)
and streams the file with an `attachment` disposition, `nosniff` and a `sandbox` Content Security
Policy, so an allowed-but-hostile file can never execute in the browser. The signing secret is a per-site secret (e.g. a `wrangler secret`,
or your host's secret store) of **at least 32 characters** — `signedLink` and `createFileRoute` reject
a shorter one at construction, since HS256's safety rests entirely on it; rotating it invalidates every
issued link.

**Links are absolute, so they need a trusted origin.** `signedLink` builds each link against Astro's `site`
(set it in `astro.config`), or against its `baseURL` option when downloads are served from another
origin; `basePath` (default `/files`) must match where the download route is mounted. It never falls back to
the request's own host, which some adapters let a sender choose, so with neither set every submission that
carries a file fails with `send` (502), and the log names `signed-link.no-base-url`.

**Retention.** Tokens are **opaque** — they carry only the storage key and an expiry, never the
filename or content-type (a JWT body is base64url, decodable by anyone holding the URL); the download
route reads the filename/type back from stored metadata. Two independent lifetimes bound exposure, and
you own both:

- **Link lifetime** — `signedLink`'s `ttlSeconds` (default 7 days) caps how long a leaked bearer link
  stays usable, independently of storage.
- **Object lifetime** — set a bucket **lifecycle rule** scoped to the `prefix` (e.g. R2's) to delete
  old uploads. Keep it **at least** as long as `ttlSeconds` so a valid link's object still exists, and
  no longer than your retention policy for the personal data those files may contain.

> **A lifecycle rule is required for production.** The toolkit enforces no object TTL of its own, and a
> link expiring never removes the stored file — only the bucket's lifecycle (or an explicit delete)
> does. **Without a lifecycle rule, uploaded files — personal data — persist in the bucket
> indefinitely**, so configuring one is a deployment step, not an optimisation.

> **Keep the upload bucket private.** Serve uploads only through `createFileRoute`, which checks each link's
> signature and expiry and always sends the file as a download. Never attach a public `r2.dev` URL or a
> custom domain to the bucket: that serves every stored file, personal data included, to anyone who learns
> its key, with no link expiry. Every upload is stored as an attachment so a file still downloads rather than
> renders if that ever happens, but it is a backstop, not a way to serve files.

**Servicing an erasure request.** `FileStorage` exposes `delete(key)` — implemented by both adapters,
and the same call the enricher's rollback uses — so removing a specific stored file on demand (e.g. a
data-subject deletion request) is a supported operation, not only a console action. It takes the bare
logical key the file was stored under (the storage applies the `prefix`), which each `FileLink` carries as
`key`. A dispatcher that records the submission (to a database, say) can store the keys from
`context.resources.files` alongside it, so a later request can be honoured with `storage.delete(key)`.

A rolled-back or lifecycle-expired object simply 410s. Deletion/erasure of stored uploads is the
bucket's job; the toolkit never retains the files or the bearer URLs itself.

### File types

`accept` takes a list of matchers, and the package ships every type it can recognise, named in `FILE_TYPES` and
gathered into ready-made groups. Each value is the matcher itself, so one composes with the others and with a
matcher of your own.

| Group            | Contains                                      |
| ---------------- | --------------------------------------------- |
| `IMAGE_TYPES`    | AVIF, GIF, HEIC, JPEG, PNG, WebP              |
| `VIDEO_TYPES`    | QuickTime, MP4, 3GP, WebM, Matroska           |
| `MEDIA_TYPES`    | `IMAGE_TYPES` and `VIDEO_TYPES`               |
| `WORD_TYPES`     | `.docx`, `.doc`                               |
| `TEXT_TYPES`     | Plain text, which includes Markdown           |
| `DOCUMENT_TYPES` | PDF, Word, OpenDocument text, RTF, plain text |
| `ALL_TYPES`      | Everything above; the default `accept`        |

`FILE_TYPES` is frozen and has the keys `avif`, `gif`, `heic`, `jpeg`, `png`, `webp`, `pdf`, `docx`, `doc`, `odt`,
`rtf`, `text`, `quicktime`, `mp4`, `threeGPP`, `webm` and `matroska`. Build an accept list from the groups and the
names, spreading a group where you want all of it:

```ts
import { FILE_TYPES, IMAGE_TYPES, WORD_TYPES } from '@nialto-services/astro-form-submissions'

// A job application: a CV in Word or PDF, or a photo of a certificate.
const accept = [FILE_TYPES.pdf, ...WORD_TYPES, ...IMAGE_TYPES]
```

A list is tried in order and the first matcher to pass wins, so a list you assemble by hand should keep three
rules that `ALL_TYPES` already follows: images before video (AVIF and HEIC share their container with video),
binary formats before RTF, and plain text last, since almost any file is valid text at one end or the other.
Each matcher also has a `label` (`Word`, `PDF`, `JPEG`) for hint text.

Every type is recognised from the file's own bytes, never its name or its `Content-Type`, and nothing is
unpacked: Word and OpenDocument files are read from their index, not inflated. The check says what a file is
shaped like, not that it is safe, so what it guarantees is deliberately narrow:

| Type              | Content type                                                              | Extension    | Guarantees                                                   |
| ----------------- | ------------------------------------------------------------------------- | ------------ | ------------------------------------------------------------ |
| Word              | `application/vnd.openxmlformats-officedocument.wordprocessingml.document` | `docx`       | Word, not macro-enabled; plain ZIP, xlsx, pptx, docm refused |
| Word 97-2003      | `application/msword`                                                      | `doc`        | Word, not Excel/PowerPoint; may carry macros                 |
| OpenDocument text | `application/vnd.oasis.opendocument.text`                                 | `odt`        | ODF text, not another ODF type                               |
| RTF               | `application/rtf`                                                         | `rtf`        | starts like RTF; may embed objects                           |
| Plain text        | `text/plain`                                                              | `txt`, `md`  | starts and ends like text; matched last                      |
| QuickTime         | `video/quicktime`                                                         | `mov`        | container type only                                          |
| MP4               | `video/mp4`                                                               | `mp4`, `m4v` | container type only                                          |
| 3GP               | `video/3gpp`                                                              | `3gp`, `3g2` | container type only                                          |
| WebM              | `video/webm`                                                              | `webm`       | container type only                                          |
| Matroska          | `video/x-matroska`                                                        | `mkv`        | container type only                                          |

Images and PDF are recognised from their signatures alone. Video is a container check, so an audio-only file in
the MP4 family (an `.m4a` listing `mp42` or `isom`) can match `FILE_TYPES.mp4`. `FILE_TYPES.mp4` refuses a file that
also declares a 3GP brand, which `FILE_TYPES.threeGPP` claims instead.

Anything that falls outside what can be read is refused rather than guessed at. The limits worth knowing:

- **Every check reads at most 64 KiB of a file in at most four reads** (`MAX_INSPECTED_BYTES` and
  `MAX_INSPECTED_READS`), however large the file is, so checking a large or hostile file costs no more than a small
  one. A custom matcher's `inspect` is held to the same budget, and one that reads past it doesn't match.
- **`.doc`** is recognised when its `WordDocument` stream is listed in the first two directory sectors of the
  compound file. A Word file that embeds an Excel or PowerPoint object whose stream sits there is refused.
- **`.docx`** is refused when the archive is ZIP64, has a comment of more than about 32 KiB, or has a central
  directory of more than 48 KiB.
- **`.odt`** is refused when it was written with a data descriptor for its `mimetype` entry.
- **Plain text** is checked at its first and last 4 KiB, or in whole when it is 8 KiB or less. It must be UTF-8,
  with or without a byte-order mark, and hold no control characters except tab, line feed, form feed and carriage
  return; UTF-16 text is refused.
- **Direct uploads** need a storage that can read ranges of an object, which `R2Storage` and `S3Storage` do. A storage that
  cannot leaves Word, OpenDocument and plain text unmatched, so those files are refused.

The default `accept` is `ALL_TYPES`, which includes video and text. To accept only images and PDF, name that list
yourself: `accept: [...IMAGE_TYPES, FILE_TYPES.pdf]`.

### Upload rules

The server's limits and the file input's `accept`, `multiple` and hint text all describe the same field, so
declare them once. `uploadRules` validates a field's limits and accepted types and freezes them; the result
spreads into `FileUploads` (or `UploadedFiles` and `createUploadRoute`, for [direct uploads](#direct-uploads)), and
`uploadInputAttributes` and `describeUploadRules` read the same object in the component.

```ts
// src/lib/uploads.ts
import { FILE_TYPES, IMAGE_TYPES, uploadRules } from '@nialto-services/astro-form-submissions'

const MB = 1024 * 1024

// A quote form with photos of the job, and a PDF of any plans.
export const quoteUploads = uploadRules({
  maxFiles: 5,
  maxFileBytes: 10 * MB,
  maxTotalBytes: 50 * MB,
  accept: [...IMAGE_TYPES, FILE_TYPES.pdf]
})
```

```ts
// In the route
import { quoteUploads } from '../../lib/uploads'

new FileUploads<Quote>({ ...quoteUploads, storage, link, attachTo: 'files' })
```

```astro
---
// In the form component
import { describeUploadRules, uploadInputAttributes } from '@nialto-services/astro-form-submissions'
import { quoteUploads } from '../lib/uploads'
---

<input type='file' name='file' {...uploadInputAttributes(quoteUploads)} />
<p>{describeUploadRules(quoteUploads)}</p>
```

`maxFileBytes` is optional and at most `maxTotalBytes` (`uploadRules` throws otherwise). Leave it out for no
separate per-file limit: the returned rules then carry `maxFileBytes: maxTotalBytes`, so a file may be as large as
the total allows and no enricher default applies behind the rules' back. Enrichers used without `uploadRules` keep
their own defaults.

`uploadInputAttributes` returns `accept` (the content types, then each type's extensions), `multiple` when more
than one file is allowed, `required` when the rules say so, and `data-astro-form-max-files`,
`data-astro-form-max-file-bytes`, `data-astro-form-max-total-bytes` and `data-astro-form-accepted-types` (the
accepted types named as the server's refusals name them, such as `PDF or Word`), which the form script reads.
`describeUploadRules` writes a sentence fitted to the rules, such as "Up to 5 files, 10 MB each, 50 MB in total.
Accepted: JPEG, PNG or PDF." or "One file, up to 5 MB. Accepted: PDF or Word."; it names a per-file limit only when
it differs from the total. Pass a template of your own for other wording or a translation; it may use `{maxFiles}`,
`{maxFileSize}`, `{maxTotalSize}` and `{types}`, and a token with no value is left as written.

```ts
describeUploadRules(quoteUploads, 'Jusqu’à {maxFiles} fichiers de {maxFileSize}. Formats : {types}.')
```

### File attachments

`FileAttachments` is the enricher for files that go with the submission instead of into storage. It reads the same
file field as `FileUploads` and applies the same checks (count, size, magic-byte type, a cleaned name that ends in
its type's extension), with the same refusals, but it stores nothing and links to nothing. Each checked file is
held in memory as an `AttachedFile` (`name`, `contentType`, `size` and `bytes()`, which reads the file once) under
`context.resources[attachTo]` (default `files`) for a dispatcher to send along. That suits an email that carries the
file itself, such as a job application with a CV. There is nothing to roll back, so a failed delivery leaves nothing
behind.

```ts
import { FILE_TYPES, FileAttachments, WORD_TYPES } from '@nialto-services/astro-form-submissions'

// …inside the route config…
enrichers: [
  new FileAttachments<Application, 'cv'>({
    field: 'cv',
    accept: [FILE_TYPES.pdf, ...WORD_TYPES],
    maxFiles: 1,
    attachTo: 'cv'
  })
]
```

| Option          | Default     | What it does                                                                                                              |
| --------------- | ----------- | ------------------------------------------------------------------------------------------------------------------------- |
| `field`         | `file`      | The form field carrying the files.                                                                                        |
| `accept`        | `ALL_TYPES` | The permitted types, checked against the files' bytes.                                                                    |
| `attachTo`      | `files`     | The `context.resources` key the files are exposed under.                                                                  |
| `maxFiles`      | 5           | The most files one submission may carry.                                                                                  |
| `maxFileBytes`  | none        | The most bytes in one file. Without it, only `maxTotalBytes` limits a file.                                               |
| `maxTotalBytes` | 5 MB        | The most bytes in all the files together, which an email has to carry. Also exported as `DEFAULT_ATTACHMENT_TOTAL_BYTES`. |
| `required`      | `false`     | Refuse an empty field with `fileRequired`.                                                                                |

The files live in the request's memory, so keep the total small; the route adds `maxTotalBytes` to the body it
will read, as it does for `FileUploads`. The rules from [`uploadRules`](#upload-rules) spread in as they do for
`FileUploads`; because they always carry a per-file limit, which is the total when the rules name none, a file may
be as large as the total allows. Refusals are logged as `file-attachments.*` (see [Logs](#logs)). `EmailDispatcher`'s
`attach` option sends these files as email attachments (see [Attaching files](#attaching-files)).

### Direct uploads

`FileUploads` reads files out of the form's multipart body, so the route has to buffer the whole body
before any size or anti-bot check. On Cloudflare Workers that body lives in the isolate's 128 MB of
memory, which every concurrent request shares, and the edge refuses bodies over 100 MB (Free and Pro
plans) outright. For photos and video, upload the files **directly to storage** instead, and let the
submission carry a signed receipt per file:

1. **`POST` the upload route** — the form's text fields (no files) plus an `uploads` field holding
   `[{ name, size, type }]`. `createUploadRoute` admits it exactly as the form route would (guards,
   schema, inspectors — so field errors arrive before anything uploads, and the Turnstile token is spent
   here), checks the declared files against the limits, and answers `{ ok: true, uploads }`: per file,
   where to upload it and a receipt.
2. **`PUT` each file** where its instruction says, with exactly the instruction's headers.
3. **`POST` the form route** with a fresh Turnstile token and one `upload` field per receipt. The
   `UploadedFiles` enricher verifies each receipt, confirms the stored object exists at the admitted size,
   sniffs its leading bytes against `accept`, and exposes the same `FileLink[]` as `FileUploads`, with
   the same rollback. A submission the enricher refuses deletes the files it claimed, and a retry
   uploads afresh; files from an attempt refused earlier (by a guard, say) are left to the bucket's
   lifecycle rule.

The client script runs all three steps for you (see [Direct uploads in the form](#direct-uploads-in-the-form)).

**Where files go is swappable** — an `UploadTarget`:

- **`R2PresignedUploadTarget`** presigns a PUT straight to R2 through its S3-compatible API (AWS
  Signature Version 4, on Web Crypto). File bytes never touch the Worker, so neither its memory nor the
  edge's request-size limit applies. It needs an R2 API token (Object Read & Write on the bucket) and a
  CORS rule on the bucket.
- **`WorkerUploadTarget`** points the browser back at the site: `createUploadPutRoute` streams each body
  into the storage without buffering it, through the bucket binding with `R2Storage` or the S3 API with
  `S3Storage`. On Workers, use it for **local development** — Miniflare's bucket has no S3 endpoint to
  presign against — and in tests. A site on Node can use it to keep the browser off the bucket's origin (no
  CORS rule, no `connect-src` entry). Each file is its own request, so on Workers the edge's request-size
  limit bounds each file. As on the presigned path, the filename travels in the
  `x-amz-meta-filename-uri` header; the grant in the URL carries only a digest of it, so request logs
  never record the name.

Pick the target by environment, e.g. presigned when the R2 credentials are set:

```ts
// src/lib/forms/upload-target.ts
export function uploadTarget(env: Env): UploadTarget {
  if (env.R2_ACCESS_KEY_ID && env.R2_SECRET_ACCESS_KEY) {
    return new R2PresignedUploadTarget({
      accountId: env.R2_ACCOUNT_ID,
      bucket: env.UPLOADS_BUCKET_NAME,
      accessKeyId: env.R2_ACCESS_KEY_ID,
      secretAccessKey: env.R2_SECRET_ACCESS_KEY,
      prefix: 'uploads/'
    })
  }

  return new WorkerUploadTarget({ secret: env.UPLOADS_LINK_SECRET, basePath: '/api/contact/uploads' })
}
```

```ts
// src/pages/api/contact/uploads/index.ts — step 1
export const POST = defineLazyRoute(async () => {
  const { env } = await import('cloudflare:workers')
  return createUploadRoute({
    guards: [new RateLimitGuard({ limiter: env.CONTACT_LIMITER })],
    schema, // the form route's own schema
    inspectors: [
      new HoneypotInspector({ fieldName: 'website' }),
      new TurnstileInspector({ secretKey: env.TURNSTILE_SECRET_KEY })
    ],
    target: uploadTarget(env),
    secret: env.UPLOADS_LINK_SECRET, // signs receipts; at least 32 characters
    maxFiles: 10,
    maxTotalBytes: 100 * 1024 * 1024,
    accept: ALL_TYPES
  })
})

// src/pages/api/contact/uploads/[token].ts — step 2, for WorkerUploadTarget
export const PUT = defineLazyRoute(async () => {
  const { env } = await import('cloudflare:workers')
  return createUploadPutRoute({
    storage: new R2Storage({ bucket: env.UPLOADS_BUCKET, prefix: 'uploads/' }),
    secret: env.UPLOADS_LINK_SECRET
  })
})

// src/pages/api/contact.ts — step 3: add the enricher beside FileUploads, attaching to the same key
enrichers: [
  new FileUploads<Enquiry>({ storage, link, attachTo: 'files' }), // multipart, for visitors without JavaScript
  new UploadedFiles<Enquiry>({
    storage,
    secret: env.UPLOADS_LINK_SECRET,
    link,
    attachTo: 'files',
    maxFiles: 10,
    maxTotalBytes: 100 * 1024 * 1024,
    accept: ALL_TYPES
  })
]
```

Keep the limits and `accept` identical on the upload route and the enricher; the enricher re-checks
them against the receipts. A declared type among `accept`'s content-types is stored as declared, and
anything else as `application/octet-stream`; the enricher refuses bytes that match nothing accepted, or
that contradict the type they were stored with.

The two enrichers can share `attachTo` because a genuine request carries either multipart files or
receipts, never both. A request that carries both is refused (`invalidForm`) and every file it
stored is deleted, so it can't double the limits or strand either set.

**Setting up R2 for presigned uploads.** Create an R2 API token with Object Read & Write on the bucket,
and give the bucket a CORS rule for the site's origins:

```json
[
  {
    "AllowedOrigins": ["https://example.com"],
    "AllowedMethods": ["PUT"],
    "AllowedHeaders": ["Content-Disposition", "Content-Type", "If-None-Match", "x-amz-meta-filename-uri"],
    "MaxAgeSeconds": 3600
  }
]
```

The browser sends every header in the rule with each upload, `Content-Disposition` included, so a rule that
leaves one out fails every presigned upload at the browser's preflight check.

The browser uploads to `https://<account-id>.r2.cloudflarestorage.com`, so a Content Security Policy
needs that origin in `connect-src`. The filename travels percent-encoded in `x-amz-meta-filename-uri`
(S3 metadata must be ASCII); `R2Storage` and `S3Storage` decode it for the download's `Content-Disposition`.

**Things to know.**

- **Receipts, upload grants and download links are separate kinds of token.** All three are signed
  with the secret you pass, but each verifier accepts only its own kind, so none can stand in for
  another. Receipts and upload URLs both last an hour by default (`receiptTTLSeconds`,
  `expiresInSeconds`, `ttlSeconds`). The URLs are granted together but the files upload one after
  another, so on a slow connection the last file starts long after the first: keep the URL lifetime no
  shorter than the receipt's.
- **A presigned URL stores exactly one object of exactly the admitted size.** Its `Content-Length` is
  signed, so R2 refuses any other size, and it carries `If-None-Match: *`, so a stored object can't be
  replaced. `WorkerUploadTarget` holds to the same rule: its `PUT` route checks the admitted size and
  answers a second upload under the same grant with 409, as it does an upload to a file a submission has
  already claimed, even once that file is deleted, so the bytes checked when the form is submitted are the
  bytes delivered. Downloads are always served as attachments with `nosniff`, as for `FileUploads`.
- **Each receipt works for one submission.** The first submission to present a receipt claims its file
  by writing an empty `<key>.claimed` marker beside it, and that write succeeds only once, even for two
  submissions racing each other. A later submission presenting the same receipt is refused with
  `uploadMissing`, and a refusal or rollback only ever deletes files its own submission claimed, so it
  can't remove a file an earlier submission delivered. The markers sit under the same `prefix`, so the
  lifecycle rule removes them with the files.
- **Names follow the checked type.** A file whose browser-reported type is accepted is named with that
  type's extension when the upload is granted, as on the multipart path. Any other file is named as given,
  because its type is only known once its bytes are checked and its stored name can't change by then; it is
  refused with `fileType` if that name ends in another type's extension.
- **Abandoned uploads** — files uploaded for a form that was never submitted, or behind a receipt that
  failed verification — are left to the bucket's lifecycle rule, which is already required (see above).
- **A dropped or quarantined request is granted nothing**, silently: the upload route answers
  `{ ok: true, uploads: [] }`, and the form route meets the same verdict on the final submission.

## The form (client enhancement)

The package ships **no markup** — you write the `<form>` and its fields, mark it with the
`data-astro-form-*` hooks below, and call `initializeForms` to progressively enhance it. Because the
DOM is entirely yours, you style it with ordinary scoped CSS: **no `:global`, and no package class
names to memorise.** The only contract is the data attributes, which are behavioural hooks, not
styling handles.

```astro
<form data-astro-form action='/api/contact' method='POST'>
  <input type='text' name='website' tabindex='-1' autocomplete='off' hidden />

  <label>
    Name <input name='name' required />
  </label>
  <label>
    Email <input name='email' type='email' required />
  </label>
  <label>
    Message <textarea name='message' required></textarea>
  </label>
  <button type='submit'>Send</button>

  <p
    data-astro-form-status
    data-astro-form-message-sending='Sending…'
    data-astro-form-message-success="Thanks — we'll be in touch."
    data-astro-form-message-generic-error='Something went wrong.'
    data-astro-form-message-network-error='Could not reach the server. Please try again.'></p>
</form>

<script>
  import { initializeForms } from '@nialto-services/astro-form-submissions/form'

  initializeForms()
  document.addEventListener('astro:page-load', initializeForms)
</script>
```

The enhancement submits via `fetch`, shows the message copy in the status element (announced to
screen readers), and guards against double-submits. One `initializeForms()` call covers forms added to
the page later too, such as a form a script renders after load or the page an Astro View Transition swaps
in. Calling it again, as the `astro:page-load` listener does, is harmless: a bound form is never bound
twice. A form moved within the page, as a drawer or dialog that re-parents its content does, keeps its
state (typed values and field errors) and goes on working. Standard submit semantics are preserved:
any submit control works (`<button>`, `<input type="submit">`, multiple named controls), and the
clicked control's name/value joins the payload. Requests are bounded by a 30-second timeout (override
per form with a `data-astro-form-submit-timeout` attribute, in milliseconds — a non-positive or non-finite value is
ignored and the default kept); a timeout shows the network-error copy. A [direct upload](#direct-uploads-in-the-form)
uses the same value as an idle deadline instead, failing once that long passes with no progress, so a
large file on a slow but moving connection still finishes.
When the form holds a Turnstile widget that hasn't issued a token yet (still loading, or an
interaction-only challenge in progress), a submit waits up to 30 seconds for one before posting, so the
attempt isn't spent on a certain verification failure.
Success requires the route's `{ ok: true }` body — any other 2xx response is treated as an error.

### The contract

`initializeForms` enhances every `[data-astro-form]` form in the document, and every one added to it
later (safe to call repeatedly). A form without its required status element is left unenhanced, with a
console warning, until the element is added. Each hook is an attribute you add to your own markup:

| Attribute                                                               | On                              | Purpose                                                                                                                                                                    |
| ----------------------------------------------------------------------- | ------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `data-astro-form`                                                       | the `<form>`                    | Marks the form for enhancement. **Required.**                                                                                                                              |
| `data-astro-form-status`                                                | an element inside the form      | The live region for status copy; also receives `data-astro-form-state` of `pending` / `success` / `error`. **Required.**                                                   |
| `data-astro-form-message-{sending,success,generic-error,network-error}` | the status element              | Client transport copy (see below).                                                                                                                                         |
| `data-astro-form-success`                                               | an element right after the form | Optional — swap the whole form out for it on success (see [Swap on success](#swap-on-success)).                                                                            |
| `data-astro-form-field-error-for="<name>"`                              | an element beside a field       | Optional co-located error slot (see [Presenting errors](#presenting-errors)).                                                                                              |
| `data-astro-form-field-error-summary`                                   | an element inside the form      | Optional central error list (see [Presenting errors](#presenting-errors)).                                                                                                 |
| `data-astro-form-file-list-for="<name>"`                                | an element inside the form      | Optional list of a file field's chosen files (see [File fields](#file-fields)).                                                                                            |
| `data-astro-form-submit-timeout`                                        | the `<form>`                    | Optional per-form request timeout, in ms (default 30000).                                                                                                                  |
| `data-astro-form-upload-action`                                         | the `<form>`                    | Optional — the upload route, opting into [direct uploads](#direct-uploads-in-the-form).                                                                                    |
| `data-astro-form-upload`                                                | a file input                    | Its files upload directly and never join a submission (with `data-astro-form-upload-action`). One per form: the first is used.                                             |
| `data-astro-form-requires-script`                                       | an element inside the form      | Optional — a `hidden`, `disabled` element the script reveals and enables (see [Fields that need the script](#fields-that-need-the-script)).                                |
| `data-astro-form-upload-field`                                          | the `<form>`                    | Optional field the file descriptors post to the upload route under (default `uploads`); match the route's `field`.                                                         |
| `data-astro-form-upload-receipt-field`                                  | the `<form>`                    | Optional field the receipts post under (default `upload`).                                                                                                                 |
| `data-astro-form-message-uploading`                                     | the status element              | Optional copy while files upload, with `{current}`, `{total}` and `{percent}` filled in; it changes as each file starts and at each 25%, so a screen reader isn't flooded. |
| `data-astro-form-file-drop-for="<name>"`                                | an element inside the form      | Optional place to drop files for a file field (see [Dropping files](#dropping-files)).                                                                                     |
| `data-astro-form-upload-progress-for="<name>"`                          | an element inside the form      | Optional progress of a field's direct upload (see [Upload progress](#upload-progress)).                                                                                    |
| `data-astro-form-analytics="<form name>"`                               | the `<form>`                    | Optional — push a `form_submission` event to `window.dataLayer` on success (see [Analytics](#analytics)).                                                                  |

The file input and the parts inside a list item take attributes of their own, listed under [File fields](#file-fields).
The script also writes some attributes for styling (see [Styling](#styling)), and keeps a few markers for its own
bookkeeping: `data-astro-form-bound` and `data-astro-form-submitting` on the form, `data-astro-form-summary-item` on
summary entries and `data-astro-form-described` on fields. Those markers aren't hooks: don't write them or style by
them, since they can change in any release.

The `data-astro-form-message-*` copy is a **different layer** from the server's `FormError` copy:
these are client transport states the server never sees — sending (in-flight), success (delivery
confirmed), generic-error (the fallback when the server body carries no `error` string), network-error
(the request never completed; without it, generic-error is shown). A business rejection's copy comes from the server's `FormError`
(`error`, and per-field `fieldErrors`); the client prefers it and only falls back to the message
attributes. Don't conflate the two.

The `initializeForms` module is plain client TypeScript imported from
`@nialto-services/astro-form-submissions/form`; your Astro build bundles it into the page's client JS
like any other `<script>`.

### File fields

A file input can list the files a person has chosen, let them add more and take any out, and check each one
before the form sends anything. Give the field a list, tied to it by name with `data-astro-form-file-list-for`,
holding a `<template>` for one item. The input takes its limits from the same [upload rules](#upload-rules) the
route uses:

```astro
---
import { describeUploadRules, uploadInputAttributes } from '@nialto-services/astro-form-submissions'
import { applicationUploads } from '../lib/uploads'
---

<form data-astro-form action='/api/application' method='POST' enctype='multipart/form-data'>
  <label for='application-cv'>CV and cover letter</label>
  <input id='application-cv' type='file' name='cv' {...uploadInputAttributes(applicationUploads)} />
  <p>{describeUploadRules(applicationUploads)}</p>
  <ul data-astro-form-file-list-for='cv' aria-label='Chosen files'>
    <template>
      <li>
        <span data-astro-form-file-name></span>
        <span data-astro-form-file-size></span>
        <span data-astro-form-file-problem hidden></span>
        <button type='button' data-astro-form-file-remove>
          Remove <span class='visually-hidden' data-astro-form-file-name></span>
        </button>
      </li>
    </template>
  </ul>
  …
</form>
```

The list can sit anywhere in the form, and two fields (or two forms, each with a `cv` field) never mix, because
each list is found by its field's name within its own form. The template's first element is copied once per
file and added to the list after the template; every slot in it is optional, and every name slot in an item is
filled, so one can sit inside the remove control. Write no `id` in the template, since it would repeat in every
item: the script gives each item's name and problem slots ids of their own and points the remove control's
`aria-describedby` at them, so a screen reader reaching the control (as a held-back send's focus can) hears which
file it removes and what is wrong with it. A visually hidden name slot inside the control, as above, also gives
each control a name of its own ("Remove cv.pdf") rather than a row of identical "Remove" buttons.

| Attribute                                                          | On                     | Purpose                                                                                                       |
| ------------------------------------------------------------------ | ---------------------- | ------------------------------------------------------------------------------------------------------------- |
| `data-astro-form-file-list-for="<name>"`                           | an element in the form | The list of the named field's files. Holds a `<template>` for one item.                                       |
| `data-astro-form-file-name`                                        | elements in the item   | Each filled with the file's name, as text (never markup), with `dir="auto"` unless it has a `dir` of its own. |
| `data-astro-form-file-size`                                        | an element in the item | Filled with the file's size, such as `2.5 MB`.                                                                |
| `data-astro-form-file-problem`                                     | an element in the item | Filled with what is wrong with the file, and hidden when nothing is.                                          |
| `data-astro-form-file-remove`                                      | a button in the item   | Takes the file out of the selection; described by the file's name and its problem.                            |
| `data-astro-form-max-files`, `-max-file-bytes`, `-max-total-bytes` | the file input         | The field's limits, as `uploadInputAttributes` writes them. A limit left out isn't checked in the browser.    |
| `data-astro-form-accepted-types`                                   | the file input         | The accepted types in the server's words, for `{types}`, as `uploadInputAttributes` writes it.                |
| `data-astro-form-message-<key>`                                    | the file input         | Optional copy for each problem (below).                                                                       |
| `data-astro-form-file-state="invalid"`                             | set on an item         | The file has a problem.                                                                                       |
| `data-astro-form-invalid`                                          | set on the list        | The field is `aria-invalid`, whether the browser's check or the server flagged it.                            |

How the field behaves:

- **Picks add up.** Each time the person opens the picker, the files they choose join those already listed. The
  same file chosen again (same name, size and modification time) is listed once; a different file that shares a
  name is kept. An input without `multiple` takes one file, and a new pick replaces it.
- **The input holds what the list shows.** Removing a file takes it out of the input too, so the form, or a
  [direct upload](#direct-uploads-in-the-form), sends exactly the listed files. Focus moves to the next file's
  remove control, or to the input once the list is empty. A field error stays while another file still has a
  problem, naming that one, and clears once none does.
- **Each file is checked** against the input's `accept` and limits, in the order chosen: its type, its size, the
  count, then the running total. Only files without a problem count towards the count and total, so taking out
  every flagged file leaves a selection the field accepts. The server still checks every file's bytes, so the
  browser's type check is lenient: a file the browser gives no type (HEIC on some systems) passes, and
  extensions match whatever their case.
- **The form isn't sent while a file has a problem**, or while a required field is empty. Nothing leaves the
  browser, a direct upload included, and the form answers as it does a server's refusal: the first problem's
  message goes in the status element (`data-astro-form-state="error"`), the field is marked and its message
  fills its error slot and the summary, `astro-form:error` fires with `{ error, fieldErrors }`, and focus moves
  to the summary, or without one to that file's remove control (the input, for an empty field). The message
  shows on the item too when the template has a problem slot.
- **A refused submission keeps the files**, so the person can fix what the server flagged and send again. A
  successful one clears them with the rest of the form, as does a reset. Disabling the field (directly or through
  a `<fieldset>`, see [Fields that come and go](#fields-that-come-and-go)) clears its selection.

The messages use the server's wording, so a limit reads the same wherever it is caught. Each can be replaced by
an attribute on the input, and the site's copy can use the same placeholders: `{maxFiles}`, `{maxFileSize}`,
`{maxTotalSize}` and `{types}`.

| Attribute on the input                    | Default                                                                                        |
| ----------------------------------------- | ---------------------------------------------------------------------------------------------- |
| `data-astro-form-message-too-many-files`  | "Please attach no more than {maxFiles} files.", or "Please attach only one file." for one file |
| `data-astro-form-message-file-too-large`  | "Each file must be {maxFileSize} or smaller."                                                  |
| `data-astro-form-message-files-too-large` | "Your files add up to more than {maxTotalSize}."                                               |
| `data-astro-form-message-file-type`       | "That file type is not accepted. Please attach {types}."                                       |
| `data-astro-form-message-file-required`   | "Please attach a file."                                                                        |

`{types}` is the input's `data-astro-form-accepted-types`, which `uploadInputAttributes` writes from the same
labels the server's refusals and `describeUploadRules` use (`PDF or Text`). On an input written by hand without
it, the script names the types from `accept` instead: its extensions, upper-cased (`PDF, TXT or MD`), or its
content types when it lists no extensions.

Styling is yours. Key off the state attributes, and use `:has()` for a wrapper:

```css
[data-astro-form-file-list-for] li[data-astro-form-file-state='invalid'] {
  color: var(--color-red);
}

[data-astro-form-file-list-for]:not(:has(li)) {
  display: none;
}

.visually-hidden {
  position: absolute;
  width: 1px;
  height: 1px;
  overflow: hidden;
  clip-path: inset(50%);
  white-space: nowrap;
}

.file-field:has([data-astro-form-invalid]) {
  border-color: var(--color-red);
}
```

Without JavaScript the template stays inert and the input is a plain file input: the browser posts whatever the
last pick chose, every file of it for a `multiple` input, and the server's checks refuse what the field doesn't
accept. A file input with no list, [drop zone](#dropping-files) or progress part is left exactly as the browser provides it, with JavaScript or without.

#### Dropping files

A file input takes files dragged onto it, and any other element can take them too: mark it with
`data-astro-form-file-drop-for`, naming the field. Dropped files join the selection exactly as picked ones do, so they
are added to the files already listed, listed once if identical, checked against the same limits and sent with the form.
A dropped file of the wrong type is listed and flagged, not skipped.

A drop zone makes the field managed on its own, so the list is optional: without one the field still accumulates,
checks and flags files, and holds the form back while one has a problem, but shows no items, so nothing on the page
lets the person remove a file short of resetting the form. Give the field a list if people should see and remove
what they dropped.

```html
<input id="quote-photos" type="file" name="photos" multiple />
<div data-astro-form-file-drop-for="photos">Drop photos here</div>
<ul data-astro-form-file-list-for="photos" aria-label="Chosen photos">
  …
</ul>
```

| Attribute                                | On                     | Purpose                                                                                             |
| ---------------------------------------- | ---------------------- | --------------------------------------------------------------------------------------------------- |
| `data-astro-form-file-drop-for="<name>"` | an element in the form | A place files can be dropped for the named field. The input itself is one without the attribute.    |
| `data-astro-form-file-drop="active"`     | set on a drop target   | A file is being dragged over it. Removed when the drag leaves, and when the file is dropped.        |
| `data-astro-form-message-only-one-file`  | the file input         | Copy for a drop of several files on a field without `multiple` (below), with the same placeholders. |

The hover state sits on the element that is hovered, so style it by attribute, and use `:has()` to style a wrapper
around it:

```css
[data-astro-form-file-drop-for] {
  border: 2px dashed var(--color-grey);
}

[data-astro-form-file-drop='active'] {
  border-color: var(--color-blue);
  background: var(--color-blue-tint);
}

.file-field:has([data-astro-form-file-drop='active']) {
  outline: 2px solid var(--color-blue);
}
```

Things to know:

- **A field that takes one file keeps the first.** When several files are dropped on an input without `multiple`,
  the first is listed and the form's status says "Only one file can be added." The field is not marked invalid; the
  notice is polite (`aria-live`) and carries no `data-astro-form-state`, and it is removed again once the next pick or
  drop is accepted, unless the status has since shown something else. Replace the copy with
  `data-astro-form-message-only-one-file`.
- **A disabled field ignores drops** (directly or through a `<fieldset>`) and shows no hover state.
- **Only dragged files count.** A drag of text, a link or an element shows nothing and is left to the browser.
- **A file dropped on the page anywhere else is cancelled.** By default a browser opens a dropped file in place of
  the page, which loses whatever the person has typed. While the page has a drop target, the script cancels that for
  any file drag that misses every target, and the cursor shows the drop isn't allowed. Text drags, and drops on
  an enabled file input the script doesn't manage (one with no list, drop zone or progress part), are left alone. A
  disabled file input takes no drop, so it is guarded like the rest of the page. The script stops guarding the page when
  the last form with a target leaves it. A drop zone of your own, outside these parts, has its file drops cancelled
  too; mark it with `data-astro-form-file-drop-for` and it becomes a target.

### Direct uploads in the form

Point the form at the upload route and mark the file inputs whose files should upload directly:

```html
<form
  data-astro-form
  data-astro-form-upload-action="/api/contact/uploads/"
  action="/api/contact/"
  method="POST"
  enctype="multipart/form-data">
  <input type="file" name="file" multiple data-astro-form-upload />
  …
  <p data-astro-form-status data-astro-form-message-uploading="Uploading file {current} of {total} ({percent}%)…" …></p>
</form>
```

When a marked input holds files, a submit runs [the three steps](#direct-uploads): it asks the upload
route where each file goes (showing its field errors, if any, before anything uploads), uploads them
one by one with `XMLHttpRequest` so it can report progress, resets the form's Turnstile widget and waits
(up to 30 seconds) for a fresh token, then posts the form with the receipts. Progress also arrives as an
`astro-form:upload-progress` event (`{ current, total, loaded, size, percent }`). With no files chosen, the
form submits exactly as before, minus the marked inputs. Without JavaScript the browser posts the files
as multipart, which `FileUploads` handles — so keep that path's limits small.

**A form has one direct-upload field.** The upload protocol has one upload action, one descriptor field and one
receipt field, so one `createUploadRoute` and one `UploadedFiles` (with the same `input`, the field's name) serve one
file input. When a form marks several inputs `data-astro-form-upload`, the first in the document is the direct
upload; the script ignores the others, leaving them as ordinary file inputs, and writes one warning to the console
naming both. Ordinary uploads, handled by `FileUploads`, may have any number of fields in a form, each with its own
enricher and rules.

#### Upload progress

While files go up, the script reports how far each has got in two optional places, both found by the field's name:

| Attribute                                      | On                     | Purpose                                                                     |
| ---------------------------------------------- | ---------------------- | --------------------------------------------------------------------------- |
| `data-astro-form-file-progress`                | an element in the item | That file's progress.                                                       |
| `data-astro-form-upload-progress-for="<name>"` | an element in the form | The whole field's progress: bytes sent over the bytes of every file chosen. |

A native `<progress>` gets its `value` (bytes sent) and `max` (bytes in all). Any other element gets the
`--astro-form-progress` custom property, from `0` to `1`, to scale a bar of your own by. Each part also carries
`data-astro-form-file-state` of `uploading` while bytes go up and `done` once all of its bytes are sent, and the item
shows the same state. A failed or refused upload returns every part to `0` and takes the state off, so a retry
starts from nothing. Only a direct upload moves them; the parts of an ordinary file field are left alone. The status
region's own announcement and the `astro-form:upload-progress` event are unchanged.

```html
<ul data-astro-form-file-list-for="photos" aria-label="Chosen photos">
  <template>
    <li>
      <span data-astro-form-file-name></span>
      <progress data-astro-form-file-progress aria-label="Upload progress"></progress>
    </li>
  </template>
</ul>
<div class="meter" data-astro-form-upload-progress-for="photos"></div>
```

```css
.meter {
  height: 0.5rem;
  background: var(--color-grey);
}

.meter::before {
  display: block;
  height: 100%;
  background: var(--color-blue);
  content: '';
  width: calc(var(--astro-form-progress, 0) * 100%);
}

[data-astro-form-upload-progress-for][data-astro-form-file-state='done'] {
  opacity: 0.6;
}
```

A progress part on a field is enough to make the script manage it, as a list or a drop zone is.

#### Fields that need the script

A direct upload has no use without JavaScript, so render its field `hidden` and `disabled`, mark it
`data-astro-form-requires-script`, and the script reveals and enables it when it binds the form. Without
JavaScript the field stays hidden and disabled, and the rest of the form still posts. Put a `<noscript>` note beside
it for visitors who would otherwise wonder where the photos went; the note is yours to write, as the package ships
no markup.

Render the element `disabled` as well as `hidden`, most of all when the field is required. A `required` control
the browser can't show blocks the whole form without JavaScript and tells the person nothing; a disabled one is
left out of that check and out of the post. Rely on `UploadedFiles`' `required` to make the field required: the
server refuses a post without the files in words a person can read. Without JavaScript such a field can't be
filled, so every post is refused that way, which the `<noscript>` note should say.

```html
<fieldset data-astro-form-requires-script hidden disabled>
  <legend>Photos</legend>
  <input type="file" name="photos" multiple data-astro-form-upload />
</fieldset>
<noscript><p>Photos can only be added with JavaScript turned on. Please email them to us instead.</p></noscript>
```

The script removes `hidden` and `disabled` from every such element inside a form it binds, and from nowhere else
on the page. It lifts them from the marked element only, so a field inside it that the site disables for its own
reasons stays disabled; disable that field itself, not the marked element, when the site needs to switch it off.

### Extras: honeypot and Turnstile

Two optional protections need **extra markup in your form** — nothing is auto-rendered:

- **Honeypot.** Add a hidden text input whose `name` matches the `HoneypotInspector`'s `fieldName`,
  and place the inspector first server-side:

  ```astro
  <input type='text' name='website' tabindex='-1' autocomplete='off' hidden />
  ```

- **Turnstile.** Add Cloudflare's loader to the page `<head>`, render the widget container **inside
  your form**, and add the `TurnstileInspector` server-side. If the loader is absent (omitted, or blocked
  by a content blocker) the form still submits, after allowing the loader two seconds to arrive, and the
  widget reset is simply skipped.

  ```html
  <!-- in <head> -->
  <script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></script>
  ```

  ```astro
  <!-- inside the <form> -->
  <div class='cf-turnstile' data-sitekey={import.meta.env.PUBLIC_TURNSTILE_SITE_KEY}></div>
  ```

  `.cf-turnstile` is Cloudflare's own class (its loader looks for it); the enhancement finds it there
  to reset the widget after success **and** after failed attempts, so a retry never resubmits an
  already-consumed token.

  Load `api.js` yourself, **once per page and only on pages that have a widget**. Without a widget it
  is a request and a script the page doesn't need, and loading it twice makes Cloudflare warn in the console
  (it still renders each widget once).

#### Styling the Turnstile widget

The script sets `data-astro-form-turnstile` on each `.cf-turnstile` container in a form: `visible` while the
widget takes up room, and `invisible` while it doesn't. An interaction-only or execute widget shows nothing
until it needs the visitor, so it stays `invisible` until then, as it does before Cloudflare's script has
rendered anything. A form without a widget has no attribute.

The attribute lets you collapse the space an invisible widget would otherwise leave behind. Put the spacing
on a wrapper, so the container itself stays free of it:

```astro
<div class='turnstile-slot'>
  <div
    class='cf-turnstile'
    data-sitekey={import.meta.env.PUBLIC_TURNSTILE_SITE_KEY}
    data-appearance='interaction-only'></div>
</div>

<style>
  .turnstile-slot {
    margin-block: 1rem;
  }

  .turnstile-slot:has([data-astro-form-turnstile='invisible']) {
    margin-block: 0;
  }
</style>
```

- **`:empty` can't do this.** The widget puts its response input and its frame inside the container, so
  the container is never empty, even while it shows nothing.
- **The measure is the container's content box**, so padding and borders on the container don't count as
  the widget showing. A `min-height` on the container itself does give it a height, so it reads as
  `visible`; style a wrapper instead, as above.

### Swap on success

By default a successful submission shows the success copy in the status element and resets the form.
To replace the form entirely instead, add an element carrying `data-astro-form-success` **immediately
after** the form — keep it hidden — and on success the whole `<form>` is swapped out for it (and
focused, so screen readers announce it; a panel without a `tabindex` is given `tabindex='-1'` so it can
take focus):

```astro
<form data-astro-form action='/api/contact' method='POST'>
  <input type='text' name='website' tabindex='-1' autocomplete='off' hidden />
  <label>
    Name <input name='name' required />
  </label>
  <button type='submit'>Send</button>
  <p data-astro-form-status data-astro-form-message-generic-error='Something went wrong.'></p>
</form>
<div data-astro-form-success role='status' tabindex='-1' hidden>
  <h2>Thanks — we'll be in touch!</h2>
</div>
```

### Events

For anything bespoke (redirects, analytics, custom swaps), the form emits bubbling events:

- `astro-form:success` — after a successful submission, dispatched **before** any swap so
  `event.target` is the still-mounted form; `detail.data` is the submitted `FormData`.
- `astro-form:error` — after a failed or unreachable submission; `detail.error` is the summary shown
  to the user and `detail.fieldErrors` is the per-field map (empty for non-validation errors). Build
  a fully bespoke error UI (e.g. a clickable error summary linking to each field) from this.

```ts
document.addEventListener('astro-form:success', (event) => {
  plausible('Form Submitted', { props: { form: (event.target as HTMLFormElement).id } })
})
```

### Analytics

Add `data-astro-form-analytics` to a form, with the form's name as its value, and each successful submission pushes
one event to `window.dataLayer`, creating the array if the page has none:

```astro
<form data-astro-form data-astro-form-analytics='quote' action='/api/quote' method='POST'></form>
```

```js
{ event: 'form_submission', form_name: 'quote' }
```

A submission the server quietly drops as spam is answered as a success, so the script counts it as one; a refusal is
not counted, and neither is a form posted without JavaScript. An empty value is a markup mistake: the script warns once
and pushes nothing.

The event is `form_submission` rather than `form_submit`, because Google Analytics 4's enhanced measurement sends its
own `form_submit` for forms it detects, and a trigger on that name would count a submission twice.

In Google Tag Manager, each container needs two things before a tag can use the event:

1. A **Custom Event** trigger whose event name is `form_submission`.
2. A **Data Layer Variable** named `form_name` (version 2), if a tag should know which form was sent. Add a filter
   to the trigger, such as `form_name` equals `quote`, to fire a tag for one form only.

Use the trigger on a GA4 event tag, for instance, and pass `form_name` along as an event parameter.

### Presenting errors

On a validation failure the server emits `{ error: <generic summary>, fieldErrors: { name: '…' } }` — the
same shape whether one field or many; other rejections carry just `{ error }`. On any rejection the client sets the status region to the summary
(`data-astro-form-state="error"`) and marks each faulty input `aria-invalid="true"`. It then renders
`fieldErrors` into **whichever surfaces the markup provides** — the same payload drives all of them,
so the site opts in by which elements it renders, no config flag:

**Highlighted inputs** (the baseline). Render nothing extra; style the marked inputs and the client
focuses the first one:

```css
[data-astro-form] input[aria-invalid='true'] {
  border-color: var(--color-red);
}
```

**Co-located messages.** Drop an error slot beside a field and the client fills it, links it via
`aria-describedby`, and unhides it:

```astro
<label>
  Email <input id='contact-email' name='email' type='email' />
</label>
<p data-astro-form-field-error-for='email' id='contact-email-error' hidden></p>
```

**Central summary list** (an error overview). Drop a `[data-astro-form-field-error-summary]` element and the
client fills it with a list of every field's message, each linking to its field, and focuses it:

```astro
<div data-astro-form-field-error-summary hidden></div>
```

Mix freely — inline, central list, both, or neither. Field marks (and both surfaces) clear on the
next submit and per-field as the user edits a flagged field (progressive recovery). The client adds
the slot's id after any ids already in the field's `aria-describedby` (a hint, say), so a screen reader
reads both, and removes only that id on recovery.

A site wanting something fully bespoke can skip all three and build its own UI from the
`astro-form:error` event (`detail.error`, `detail.fieldErrors`).

Accessibility: the summary is announced once via the status region's `aria-live="polite"`; per-field
messages are linked with `aria-describedby` so they're read **on focus**, not mass-announced (so they
are deliberately **not** `role="alert"`); and focus lands on the summary list when present, otherwise
the first invalid field.

### Fields that come and go

A form can show a section only when it applies: a quote request that asks for a budget and photos, a job
application that asks for a visa status only of some applicants. You write the listener, since the toolkit
knows nothing of your fields, and it toggles `hidden` and `disabled` together, on a `<fieldset>` for a whole
section, once on load and again on every change. The markup ships plain, so without JavaScript the section
shows:

```astro
<select id='enquiry' name='enquiry'>
  <option value='general'>General question</option>
  <option value='quote'>Quote request</option>
</select>

<fieldset data-section='quote'>
  <legend>Your quote</legend>
  <label>
    Budget <input name='budget' />
  </label>
  <p data-astro-form-field-error-for='budget' id='quote-budget-error' hidden></p>
</fieldset>

<script>
  const enquiry = document.querySelector('#enquiry')
  const quote = document.querySelector('[data-section="quote"]')

  const showSectionForEnquiry = () => {
    const applies = enquiry.value === 'quote'
    quote.hidden = !applies
    quote.disabled = !applies
  }

  enquiry.addEventListener('change', showSectionForEnquiry)
  showSectionForEnquiry()
</script>
```

`disabled` is what takes a field out of the submission: the browser leaves a disabled field out of the data it
sends, and the script follows it. A disabled field, or one inside a disabled `<fieldset>`, loses its
`aria-invalid` mark, its error slot and its summary entry the moment it is disabled, and is never focused or
listed when errors are shown, even if your own `fieldErrors` or a late response names it. A field that is only
`hidden` is still sent, and its errors stay, so `hidden` alone suits a field the person doesn't need to see but
the route should still receive.

Without JavaScript your listener doesn't run, so every section shows and every field is submitted. The schema
must therefore accept all of them at once: mark each section's fields optional, and check in the schema that
the section the visitor chose is complete.

### Without JavaScript

A form posted by the browser itself, with JavaScript turned off, still reaches the route, and the browser
shows whatever comes back. The route tells such a post apart by its `Accept` header, which names `text/html`
(the script asks for `application/json`, and `fetch()` accepts anything), and answers it in a form a person
can read:

- **Success**, including a submission quietly dropped as spam, redirects to `successURL` (a thank-you page,
  or simply `/`). Without one, the response is the line "Form submitted. Please return to the home page."
- **A refusal** is plain text with the same message the form would show, each field's message on its own
  line, then "Please go back and try again. If JavaScript is turned off in your browser, turning it on may
  help.", keeping the refusal's status.

Both lines are copy like any other, under the keys `plainSubmitted` and `plainRetry` (see [Errors](#errors)).
A form protected by Turnstile can't be sent without JavaScript, since the widget needs it to issue a token,
so such a post is always refused, with that retry line.

## Styling

Styling is **entirely yours** — the markup is too, so ordinary scoped `<style>` rules reach it with no
`:global` and no package class names to track. The enhancement exposes these state hooks to key off:

- `data-astro-form-state` on the status element — `pending` / `success` / `error` while submitting.
- `aria-invalid="true"` on each faulty field (plus your own `[data-astro-form-field-error-for]` /
  `[data-astro-form-field-error-summary]` elements, which the client fills).
- `data-astro-form-file-state="invalid"` on a listed file with a problem, and `data-astro-form-invalid` on a file
  field's list while the field is invalid (see [File fields](#file-fields)).
- `data-astro-form-file-drop="active"` on a drop target while a file is dragged over it (see
  [Dropping files](#dropping-files)).
- `data-astro-form-file-state` of `uploading` / `done` on a listed file and its progress parts during a direct upload
  (see [Upload progress](#upload-progress)), and the `--astro-form-progress` custom property on a progress part that
  isn't a `<progress>`.
- `data-astro-form-turnstile` of `visible` / `invisible` on a Turnstile container (see
  [Styling the Turnstile widget](#styling-the-turnstile-widget)).

```css
[data-astro-form-status][data-astro-form-state='error'] {
  color: var(--color-red);
}

[data-astro-form] input[aria-invalid='true'] {
  border-color: var(--color-red);
}
```

## Secrets

The toolkit reads no environment variables itself — you pass secrets into the inspectors and dispatchers you
construct (see [The route](#the-route)), so where they load from is the site's choice. Keep them in
your host's secret store — a `.env` file locally and your platform's secrets in production (on
Cloudflare, Wrangler's `.dev.vars` and `wrangler secret`) — and wire them in:

- Postmark: `token` (transport), `from`/`to` (email dispatcher)
- Turnstile: `secretKey` (inspector)
- Discord (optional): a `webhookURL` (dispatcher)
- File uploads (optional): a signing `secret` of at least 32 random characters, shared by `signedLink`,
  `createFileRoute` and, for direct uploads, `createUploadRoute`, `UploadedFiles`, `WorkerUploadTarget`
  and `createUploadPutRoute`. Rotating it invalidates every download link already sent and every receipt
  in flight.
- Direct uploads to R2 (optional): an R2 API token's `accessKeyId` and `secretAccessKey`
  (`R2PresignedUploadTarget`)
- Storage outside Workers (optional): an API token with Object Read & Write on the bucket (`S3Storage`); for R2,
  the same token as `R2PresignedUploadTarget`'s

Validate them where you read them: `requireEnv(env, [...keys])` returns the values typed as present and
throws a `MissingEnvError` listing every key that is absent or empty (never a value, so it is safe to log).
Leave optional ones, such as a Discord webhook, out of the list.

`PUBLIC_TURNSTILE_SITE_KEY` stays a build-time public var (each host's `PUBLIC_`/build env) for the widget.

## Worked examples

Two complete forms, each a route and the markup that goes with it. Both run on Cloudflare Workers, so they read
their secrets inside `defineLazyRoute` (see [The route](#the-route)); on a Node host, build the same route at module
scope from `process.env`. The upload rules for both live in one shared module, `src/lib/uploads.ts`.

### An application form that emails the CV

A job application form takes a CV and an optional cover letter, and sends three emails:

1. a **notification** to the site owner, with the files attached, which the owner can reply to;
2. a **copy to a fixed inbox**, such as a shared hiring mailbox or an applicant-tracking system's intake address,
   also with the files attached;
3. an **acknowledgement** to the applicant, with no files and no links.

The files travel inside the emails through [`FileAttachments`](#file-attachments), so nothing is stored, and there is
no bucket, lifecycle rule or download route to set up.

> **Never attach files to an email whose address the sender typed.** The applicant's `email` is whatever they
> entered. An email that attaches the files and goes to that address sends any file the form accepts to any address
> the sender chooses, from your verified sender, which makes the form a relay. Attach only to addresses your server
> chooses: a fixed inbox, as here, or one looked up on the server (from a job id, say). The acknowledgement is the
> one email addressed to the applicant, so it sets neither `attach` nor `attachments`. `replyTo` is safe to take from
> the submission, since it only decides where a reply goes.

The rules declare the field once, for the route, the input and its hint:

```ts
// src/lib/uploads.ts
import { FILE_TYPES, uploadRules, WORD_TYPES } from '@nialto-services/astro-form-submissions'

const MB = 1024 * 1024

// A CV and an optional cover letter. The total stays well inside what one email can carry (see below).
export const applicationUploads = uploadRules({
  maxFiles: 2,
  maxTotalBytes: 5 * MB,
  accept: [FILE_TYPES.pdf, ...WORD_TYPES, FILE_TYPES.odt],
  required: true
})
```

```ts
// src/pages/api/application.ts
import {
  createFormRoute,
  defineLazyRoute,
  EmailDispatcher,
  FileAttachments,
  HoneypotInspector,
  PostmarkTransport,
  RateLimitGuard,
  requireEnv,
  submissionAcknowledgementTemplates,
  submissionNotificationTemplates,
  TurnstileInspector
} from '@nialto-services/astro-form-submissions'
import { z } from 'zod'
import { applicationUploads } from '../../lib/uploads'

export const prerender = false

const schema = z.object({
  name: z.string().max(120),
  email: z.email('Please enter a valid email address.').max(200),
  phone: z.string().max(40).optional(),
  role: z.enum(['driver', 'warehouse', 'office'], 'Please choose a role.'),
  message: z.string().max(5000, 'Please keep your message under 5,000 characters.').optional()
})

type Application = z.infer<typeof schema>

export const POST = defineLazyRoute(
  async () => {
    const { env } = await import('cloudflare:workers')
    const secrets = requireEnv(env, [
      'TURNSTILE_SECRET_KEY',
      'POSTMARK_TOKEN',
      'POSTMARK_FROM',
      'APPLICATIONS_TO',
      'HIRING_INBOX',
      'APPLICATIONS_REPLY_TO'
    ])
    const transport = new PostmarkTransport({ token: secrets.POSTMARK_TOKEN })

    const ownerNotification = new EmailDispatcher({
      transport,
      templates: submissionNotificationTemplates<Application>({
        fields: ['name', 'email', 'phone', 'role', 'message'],
        formName: 'Job application'
      }),
      from: secrets.POSTMARK_FROM,
      to: secrets.APPLICATIONS_TO,
      replyTo: (submission) => submission.email,
      attach: 'cv'
    })

    const hiringInboxCopy = new EmailDispatcher({
      transport,
      templates: submissionNotificationTemplates<Application>({
        fields: ['name', 'email', 'role'],
        formName: 'Job application'
      }),
      from: secrets.POSTMARK_FROM,
      to: secrets.HIRING_INBOX,
      attach: 'cv'
    })

    // Addressed to what the applicant typed, so it carries no files, no links and none of their free text: `role`
    // is one of the schema's three values.
    const acknowledgement = new EmailDispatcher({
      transport,
      templates: submissionAcknowledgementTemplates<Application>({
        fields: ['role'],
        formName: 'Job application',
        message: "Thanks for applying. We'll read your application and reply within two weeks."
      }),
      from: secrets.POSTMARK_FROM,
      to: (submission) => submission.email,
      replyTo: secrets.APPLICATIONS_REPLY_TO,
      required: false
    })

    return createFormRoute({
      schema,
      guards: [new RateLimitGuard({ limiter: env.APPLICATION_LIMITER })],
      inspectors: [
        new HoneypotInspector({ fieldName: 'website' }),
        new TurnstileInspector({ secretKey: secrets.TURNSTILE_SECRET_KEY })
      ],
      enrichers: [new FileAttachments({ ...applicationUploads, field: 'cv', attachTo: 'cv' })],
      dispatchers: [[ownerNotification, hiringInboxCopy], [acknowledgement]]
    })
  },
  { onError: (error) => console.error('Application form build error:', error) }
)
```

The form gives the file field a list, so the applicant sees what they chose and can take a file out, and an error
slot for each field. Load Cloudflare's `api.js` once in the page's `<head>` for the widget (see
[Extras](#extras-honeypot-and-turnstile)):

```astro
---
// src/components/ApplicationForm.astro
import { describeUploadRules, uploadInputAttributes } from '@nialto-services/astro-form-submissions'
import { applicationUploads } from '../lib/uploads'
---

<form data-astro-form action='/api/application' method='POST' enctype='multipart/form-data'>
  <input type='text' name='website' tabindex='-1' autocomplete='off' hidden />

  <div data-astro-form-field-error-summary hidden></div>

  <label for='application-name'>Name</label>
  <input id='application-name' name='name' autocomplete='name' required />
  <p data-astro-form-field-error-for='name' id='application-name-error' hidden></p>

  <label for='application-email'>Email</label>
  <input id='application-email' name='email' type='email' autocomplete='email' required />
  <p data-astro-form-field-error-for='email' id='application-email-error' hidden></p>

  <label for='application-phone'>Phone (optional)</label>
  <input id='application-phone' name='phone' type='tel' autocomplete='tel' />

  <label for='application-role'>Role</label>
  <select id='application-role' name='role' required>
    <option value=''>Choose a role</option>
    <option value='driver'>Driver</option>
    <option value='warehouse'>Warehouse</option>
    <option value='office'>Office</option>
  </select>
  <p data-astro-form-field-error-for='role' id='application-role-error' hidden></p>

  <label for='application-message'>Anything else we should know? (optional)</label>
  <textarea id='application-message' name='message'></textarea>
  <p data-astro-form-field-error-for='message' id='application-message-error' hidden></p>

  <div class='file-field'>
    <label for='application-cv'>CV and cover letter</label>
    <input
      id='application-cv'
      type='file'
      name='cv'
      aria-describedby='application-cv-hint'
      data-astro-form-message-file-required='Please attach your CV.'
      {...uploadInputAttributes(applicationUploads)}
    />
    <p id='application-cv-hint'>{describeUploadRules(applicationUploads)}</p>

    <ul data-astro-form-file-list-for='cv' aria-label='Chosen files'>
      <template>
        <li>
          <span data-astro-form-file-name></span>
          <span data-astro-form-file-size></span>
          <span data-astro-form-file-problem hidden></span>
          <button type='button' data-astro-form-file-remove>
            Remove <span class='visually-hidden' data-astro-form-file-name></span>
          </button>
        </li>
      </template>
    </ul>
    <p data-astro-form-field-error-for='cv' id='application-cv-error' hidden></p>
  </div>

  <div class='cf-turnstile' data-sitekey={import.meta.env.PUBLIC_TURNSTILE_SITE_KEY}></div>

  <button type='submit'>Send application</button>

  <p
    data-astro-form-status
    data-astro-form-message-sending='Sending your application…'
    data-astro-form-message-success='Thanks, your application has been sent.'
    data-astro-form-message-generic-error='Something went wrong. Please try again.'
    data-astro-form-message-network-error="We couldn't reach the server. Please check your connection and try again."></p>
</form>

<script>
  import { initializeForms } from '@nialto-services/astro-form-submissions/form'

  initializeForms()
</script>
```

The hint reads "Up to 2 files, 5 MB in total. Accepted: PDF, Word or OpenDocument.", and the input's `accept`,
`multiple`, `required` and limits come from the same rules, so the browser, the hint and the server never disagree.

**How large the files can be.** Three limits stand between a file and the inbox, and the rules set the first two:

1. **In the browser.** `uploadInputAttributes` writes the field's limits onto the input, so the script flags a file
   that takes the field past 5 MB as soon as it is chosen, in the server's own `filesTooLarge` wording, and sends
   nothing until the applicant takes it out. Without JavaScript there is no such check, and the server's own catches it.
2. **On the server.** `FileAttachments` refuses files over `maxTotalBytes` with `filesTooLarge`, marked on the `cv`
   field. Its total also widens the route's body cap to 1 MiB plus 5 MB, so a body far larger than any genuine
   application is refused with `requestTooLarge` (413) before it is parsed.
3. **At Postmark.** Postmark accepts at most 10 MB per message, **counted after base64**, which makes a file about a
   third larger: 5 MB of files is about 7 MB in the message, which leaves room for the email itself.
   `PostmarkTransport` measures each message before sending it and refuses one over the limit without calling
   Postmark, logged as `postmark.message-too-large`; the delivery fails, and the applicant is answered with `send`
   (502). Each attaching email is its own message, measured on its own.

Raise `maxTotalBytes` only as far as the encoded files and the email still fit under 10,000,000 bytes
(`POSTMARK_MAX_MESSAGE_BYTES`), which allows a little over 7 MB of files. For anything larger, store the files and
email links to them, as the next example does.

Things to know:

- **The groups set the order.** The two attaching emails share the first [group](#dispatch-groups), so neither waits
  on the other, and the acknowledgement waits in the second, so an applicant is thanked only once the application
  has reached the owner. Both attaching emails are required (`EmailDispatcher`'s default), so if either fails the
  applicant is asked to send again, and the retry repeats whichever one did arrive. Set `required: false` on the
  copy if a missed copy matters less than a duplicate.
- **`exposesResources` doesn't come into it.** Attached files are held in memory for the request and never stored,
  so there is nothing to keep or roll back, and attaching leaves the flag as the templates set it: `false` here,
  since none of them renders upload links.
- **Quarantine withholds the files too.** None of the three emails sets `acceptsQuarantined`, so a submission an
  inspector quarantines sends nothing, and its files go nowhere.
- **Turnstile needs JavaScript**, so this form can't be sent without it: the route answers a plain post with the
  retry line (see [Without JavaScript](#without-javascript)).

### A quote form with photos and video

A quote request takes up to ten photos or short videos of the job. Video is too large to pass through the route, so
the files go [straight to storage](#direct-uploads) and the email links to them. A direct upload needs the script,
so the field appears only when it can work, and the rest of the form still posts without JavaScript.

```ts
// src/lib/uploads.ts
import { MEDIA_TYPES, uploadRules } from '@nialto-services/astro-form-submissions'

const MB = 1024 * 1024

// WorkerUploadTarget, used in local development, sends each file through the Worker, where Cloudflare refuses a
// request over 100 MB; a per-file limit below that behaves the same in development and production.
export const quoteMedia = uploadRules({
  maxFiles: 10,
  maxFileBytes: 90 * MB,
  maxTotalBytes: 300 * MB,
  accept: MEDIA_TYPES
})
```

```ts
// src/lib/quote-form.ts
import { z } from 'zod'

// The upload route admits a submission before anything uploads, so it validates the same fields as the form route.
export const quoteSchema = z.object({
  name: z.string().max(120),
  email: z.email('Please enter a valid email address.').max(200),
  postcode: z.string().max(10),
  details: z.string().max(5000, 'Please keep the details under 5,000 characters.')
})

export type Quote = z.infer<typeof quoteSchema>
```

The upload route is step 1 of a [direct upload](#direct-uploads). The `uploadTarget` helper and, for
`WorkerUploadTarget`, the `PUT` route are the ones shown there, with the target's `basePath` set to
`/api/quote/uploads`:

```ts
// src/pages/api/quote/uploads/index.ts
import {
  createUploadRoute,
  defineLazyRoute,
  HoneypotInspector,
  RateLimitGuard,
  requireEnv
} from '@nialto-services/astro-form-submissions'
import { uploadTarget } from '../../../../lib/forms/upload-target'
import { quoteSchema } from '../../../../lib/quote-form'
import { quoteMedia } from '../../../../lib/uploads'

export const prerender = false

export const POST = defineLazyRoute(async () => {
  const { env } = await import('cloudflare:workers')
  const secrets = requireEnv(env, ['UPLOADS_LINK_SECRET'])

  return createUploadRoute({
    ...quoteMedia,
    input: 'media',
    schema: quoteSchema,
    guards: [new RateLimitGuard({ limiter: env.QUOTE_LIMITER })],
    inspectors: [new HoneypotInspector({ fieldName: 'website' })],
    target: uploadTarget(env),
    secret: secrets.UPLOADS_LINK_SECRET
  })
})
```

```ts
// src/pages/api/quote.ts
import {
  createFormRoute,
  defineLazyRoute,
  EmailDispatcher,
  HoneypotInspector,
  PostmarkTransport,
  R2Storage,
  RateLimitGuard,
  requireEnv,
  signedLink,
  submissionNotificationTemplates,
  UploadedFiles
} from '@nialto-services/astro-form-submissions'
import { quoteSchema, type Quote } from '../../lib/quote-form'
import { quoteMedia } from '../../lib/uploads'

export const prerender = false

export const POST = defineLazyRoute(async () => {
  const { env } = await import('cloudflare:workers')
  const secrets = requireEnv(env, ['UPLOADS_LINK_SECRET', 'POSTMARK_TOKEN', 'POSTMARK_FROM', 'QUOTES_TO'])
  const storage = new R2Storage({ bucket: env.UPLOADS_BUCKET, prefix: 'uploads/' })

  return createFormRoute({
    schema: quoteSchema,
    guards: [new RateLimitGuard({ limiter: env.QUOTE_LIMITER })],
    inspectors: [new HoneypotInspector({ fieldName: 'website' })],
    enrichers: [
      new UploadedFiles<Quote>({
        ...quoteMedia,
        input: 'media',
        storage,
        secret: secrets.UPLOADS_LINK_SECRET,
        link: signedLink({ secret: secrets.UPLOADS_LINK_SECRET }),
        attachTo: 'files'
      })
    ],
    dispatchers: [
      new EmailDispatcher({
        transport: new PostmarkTransport({ token: secrets.POSTMARK_TOKEN }),
        templates: submissionNotificationTemplates<Quote, 'files'>({
          fields: ['name', 'email', 'postcode', 'details'],
          formName: 'Quote request',
          attachments: 'files'
        }),
        from: secrets.POSTMARK_FROM,
        to: secrets.QUOTES_TO,
        replyTo: (submission) => submission.email
      })
    ],
    successURL: '/quote/thanks/'
  })
})
```

The form marks the media field for direct upload and gives it every part: the list, a drop zone, a progress bar for
each file and one for the whole field, and an error slot. The fieldset is `hidden`, `disabled` and marked
`data-astro-form-requires-script`, so the script reveals and enables it, and the `<noscript>` note beside it is the
site's own:

```astro
---
// src/components/QuoteForm.astro
import { describeUploadRules, uploadInputAttributes } from '@nialto-services/astro-form-submissions'
import { quoteMedia } from '../lib/uploads'

const mediaHint = describeUploadRules(
  quoteMedia,
  'Up to {maxFiles} photos or videos, {maxFileSize} each, {maxTotalSize} in all.'
)
---

<form data-astro-form data-astro-form-upload-action='/api/quote/uploads/' action='/api/quote/' method='POST'>
  <input type='text' name='website' tabindex='-1' autocomplete='off' hidden />

  <label for='quote-name'>Name</label>
  <input id='quote-name' name='name' autocomplete='name' required />
  <p data-astro-form-field-error-for='name' id='quote-name-error' hidden></p>

  <label for='quote-email'>Email</label>
  <input id='quote-email' name='email' type='email' autocomplete='email' required />
  <p data-astro-form-field-error-for='email' id='quote-email-error' hidden></p>

  <label for='quote-postcode'>Postcode of the job</label>
  <input id='quote-postcode' name='postcode' autocomplete='postal-code' required />
  <p data-astro-form-field-error-for='postcode' id='quote-postcode-error' hidden></p>

  <label for='quote-details'>What needs doing?</label>
  <textarea id='quote-details' name='details' required></textarea>
  <p data-astro-form-field-error-for='details' id='quote-details-error' hidden></p>

  <fieldset class='file-field' data-astro-form-requires-script hidden disabled>
    <legend>Photos and videos of the job (optional)</legend>
    <input
      id='quote-media'
      type='file'
      name='media'
      aria-describedby='quote-media-hint'
      data-astro-form-upload
      {...uploadInputAttributes(quoteMedia)}
    />
    <p id='quote-media-hint'>{mediaHint}</p>

    <div class='drop-zone' data-astro-form-file-drop-for='media'>
      Or drop them here
    </div>

    <ul data-astro-form-file-list-for='media' aria-label='Chosen photos and videos'>
      <template>
        <li>
          <span data-astro-form-file-name></span>
          <span data-astro-form-file-size></span>
          <progress data-astro-form-file-progress value='0' aria-label='Upload progress'></progress>
          <span data-astro-form-file-problem hidden></span>
          <button type='button' data-astro-form-file-remove>
            Remove <span class='visually-hidden' data-astro-form-file-name></span>
          </button>
        </li>
      </template>
    </ul>

    <progress data-astro-form-upload-progress-for='media' value='0' aria-label='All files'></progress>
    <p data-astro-form-field-error-for='media' id='quote-media-error' hidden></p>
  </fieldset>
  <noscript>
    <p>
      Adding photos and videos needs JavaScript. You can still send your request without them, and we'll ask for them by
      email.
    </p>
  </noscript>

  <button type='submit'>Request a quote</button>

  <p
    data-astro-form-status
    data-astro-form-message-sending='Sending your request…'
    data-astro-form-message-uploading='Uploading file {current} of {total} ({percent}%)…'
    data-astro-form-message-success="Thanks, we've got your request and will be in touch soon."
    data-astro-form-message-generic-error='Something went wrong. Please try again.'
    data-astro-form-message-network-error="We couldn't reach the server. Please check your connection and try again."></p>
</form>

<script>
  import { initializeForms } from '@nialto-services/astro-form-submissions/form'

  initializeForms()
</script>

<style>
  .drop-zone {
    padding: 1rem;
    border: 2px dashed var(--color-grey);
  }

  .drop-zone[data-astro-form-file-drop='active'] {
    border-color: var(--color-blue);
  }

  li[data-astro-form-file-state='invalid'] {
    color: var(--color-red);
  }

  progress:not([data-astro-form-file-state]) {
    display: none;
  }

  .visually-hidden {
    position: absolute;
    width: 1px;
    height: 1px;
    overflow: hidden;
    clip-path: inset(50%);
    white-space: nowrap;
  }
</style>
```

Things to know:

- **One rules object, four places.** `createUploadRoute` checks the declared files against `quoteMedia`, `UploadedFiles`
  checks the receipts against it again, `uploadInputAttributes` gives the input its `accept`, `multiple` and limits,
  and the hint states them. `input: 'media'` on both routes names the file input, so a refusal marks it.
- **No `FileUploads`, and no `enctype`.** Without the script the media field stays hidden, so a plain post carries
  only text and never needs a multipart path; the route answers it with a redirect to `successURL`. A form that
  should take files without JavaScript too shows the field and adds `FileUploads` beside `UploadedFiles`, as in
  [Direct uploads](#direct-uploads).
- **No Turnstile**, so the form still posts without JavaScript; the honeypot and the rate limit screen it. Add
  Turnstile to both routes and the form, as in the application form, where bot protection matters more than visitors
  without JavaScript. The script then resets the widget between the upload route and the final post.
- **The progress bars start at `value='0'`**, which keeps a native `<progress>` from showing as indeterminate before
  anything uploads, and the style above hides each until it has a state. A failed or refused upload returns them
  to `0` and takes the state off, so they hide again.
- **The links need a trusted origin and a lifecycle rule.** `signedLink` builds them against Astro's `site`,
  `createFileRoute` serves them, and the bucket needs a lifecycle rule (see [File uploads](#file-uploads)). The email
  renders the links, so it exposes resources, and the files are kept once it is delivered.
- **The drop zone guards the page.** While it is on the page, a file dropped anywhere else is cancelled rather than
  opened in place of the form (see [Dropping files](#dropping-files)).

## À la carte and bespoke flows

File uploads, rate limiting, per-file size limits and a request-body cap are all first-class (see
[File uploads](#file-uploads) and [Guards](#guards)), so a form that needs them stays on the factory.
Genuinely bespoke flows can still import any piece on its own (`TurnstileInspector`, `FileUploads`,
`EmailDispatcher`, `createFileRoute`, `getField`, the response helpers) rather than the factory.

`RateLimitGuard` accepts any `RateLimiter` backing store — see [Guards](#guards) for the bundled
`InMemoryRateLimiter` and the shared-store options (Cloudflare binding, Redis, Upstash, Durable Object)
for production.
