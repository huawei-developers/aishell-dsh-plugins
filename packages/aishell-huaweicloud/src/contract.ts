/**
 * What one API takes, read out of the catalogue's own document.
 *
 * ## Why this is not part of the catalogue reader
 *
 * The catalogue answers documents — swagger files, listings, region tables —
 * and `apiexplorer` decides which document a question needs. Turning a document
 * into the facts a request is built from is a separate job with its own hard
 * part: the document describes an API, not a request, and a caller who reads it
 * as the latter gets a request wrong.
 *
 * ## The gap, and how it is closed
 *
 * A swagger says what each object requires *of its own properties*. A caller
 * needs to know what the request requires, which is the conjunction down the
 * path — see {@link flattenBody}. Two smaller decisions follow from the same
 * idea: a description is documentation and only its first sentence survives,
 * and a `$ref` is resolved against whichever shared parameter list the document
 * uses, because the catalogue emits both dialects.
 *
 * ## What the cut keeps, and why the line is drawn there
 *
 * A description is prose about what a field is; a constraint is what the
 * service will accept. The first is usually restated by the field's own name,
 * so dropping it costs little and saves most of the document's weight. The
 * second cannot be inferred from anything — an enum spells values nobody can
 * guess, and a date format is a 400 that names the field and not the format.
 * So descriptions are shortened but never emptied, and the one constraint kept
 * beside them is the enum: see {@link enumOf}.
 *
 * @module @huaweidevtools/aishell-dsh-huaweicloud/contract
 */

import { ToolRefusal } from '@huaweidevtools/aishell-dsh-connectors'
import { refusalFor, signedRequest, type CloudCredentials } from './http.ts'

/** One parameter of an operation. */
export interface ContractParam {
  readonly name: string
  /** Where it goes: `path`, `query`, `header` or `body`. */
  readonly in: string
  readonly type: string
  readonly required: boolean
  readonly description: string
  /**
   * The values the document allows, when it names them.
   *
   * **An enum is the difference between one call and four.** A parameter
   * documented only as `账户类型` accepts any string, so the only way to learn
   * the spelling the service wants is to send one and read the rejection, and
   * `BALANCE_TYPE_DEBIT` is not guessable. This is the one constraint kept out
   * of the cut, because it is the one that cannot be derived from anything
   * else in the document.
   */
  readonly enum?: readonly string[]
  /** Body parameters only: every field the body accepts, flattened. */
  readonly fields?: readonly BodyField[]
}

/** One field of a request body, flattened to a path. */
export interface BodyField {
  /** Its path in the body, such as `server.nics[].subnet_id`. */
  readonly path: string
  readonly type: string
  /** Required *of the object that holds it*, not of the request. */
  readonly required: boolean
  readonly description: string
  /** The values the document allows, when it names them. */
  readonly enum?: readonly string[]
}

/** One operation of an API. */
export interface ContractOperation {
  readonly method: string
  readonly path: string
  readonly requiredParams: readonly ContractParam[]
  readonly optionalParams: readonly ContractParam[]
}

/** One API's contract, flattened for a caller. */
export interface Contract {
  readonly name: string
  readonly summary: string
  /**
   * The host the documentation shows.
   *
   * **Not necessarily where this request goes.** The swagger carries whichever
   * region the catalogue is documenting; the region a caller is deploying into is
   * its own, and `endpoints: true` is what answers that.
   */
  readonly host: string
  readonly basePath: string
  readonly operations: readonly ContractOperation[]
}

/**
 * The part of a description a caller needs.
 *
 * ## Why the first line is not the right cut
 *
 * The catalogue's descriptions are documentation, and the part that says what a
 * field accepts is often in a two-row table rather than the opening sentence:
 *
 * ```
 * |参数名称:账户类型|
 * |参数说明:账户类型。取值 BALANCE_TYPE_DEBIT …。查询跨度不能超过 1 年。|
 * ```
 *
 * Taking the first line of that yields `|参数名称:账户类型|` — a label with the
 * answer cut off, which is what a caller then has to learn by sending a request
 * and reading a 400. So the `参数说明` row is preferred when the description is
 * that shape, and the first sentence is the fallback for prose.
 *
 * ## Why the result is still short
 *
 * Descriptions run to paragraphs with links and examples; measured, keeping
 * them whole doubles the compact contract. This keeps the row that carries the
 * constraint and drops the rest, which is the same trade the contract makes
 * everywhere else.
 *
 * @param text - the document's description.
 * @returns one short line about the field, empty when the description is not a
 *   string.
 */
function brief(text: unknown): string {
  if (typeof text !== 'string') return ''
  const lines = text.split('\n').map(line => line.trim()).filter(line => line !== '')
  // The row that states the constraint, when the description is a table.
  const stated = lines.find(line => line.includes('参数说明'))
  const source = stated === undefined ? lines[0] ?? '' : stated
  const stripped = stated === undefined
    ? source
    // The label in front of the colon is the document's own scaffolding, not
    // part of the sentence.
    : source.replace(/^\|?参数说明[:：]/, '').replace(/\|$/, '')
  const sentence = stripped.split('。')[0] ?? ''
  return sentence.slice(0, 160)
}

/**
 * The values a schema closes its set to, when it does.
 *
 * ## Why this one constraint survives the cut
 *
 * Every other keyword a schema carries — a format, a bound, a pattern — is
 * either derivable from the field, or stated in the description that
 * {@link brief} already keeps, or enforced by a rejection that names it. An
 * enum is none of those: `BALANCE_TYPE_DEBIT` has no spelling a caller can
 * infer, and the document is the only place it appears.
 *
 * @param schema - the schema, already resolved past any `$ref`.
 * @returns the permitted values as text, absent when the document names none.
 */
function enumOf(schema: Schema | undefined): readonly string[] | undefined {
  if (schema === undefined || !Array.isArray(schema.enum)) return undefined
  const values = schema.enum
    .filter((value): value is string | number | boolean =>
      typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean')
    .map(value => String(value))
  return values.length === 0 ? undefined : values
}

/** A swagger schema, as loosely as this module reads it. */
export interface Schema {
  readonly $ref?: string
  readonly type?: string
  readonly properties?: Record<string, Schema>
  readonly items?: Schema
  readonly required?: readonly string[]
  readonly description?: string
  /** The permitted values, when the document closes the set. */
  readonly enum?: readonly unknown[]
}

/**
 * Flatten a body schema into the field paths it accepts.
 *
 * ## What `required` means here
 *
 * **Whether a caller must send this path in this request** — the conjunction of
 * every object on the way down. A body may require `server`, `server` may be
 * silent about `publicip`, and `publicip` may require `eip`; then `eip` is
 * required *of `publicip`* and not of the request, because `publicip` itself may
 * be omitted. Reporting the inner requirement alone tells a caller to send fifty
 * fields for a request that needs a handful.
 *
 * ## Why a container is emitted only when it is required
 *
 * A path is a place to put a value; an object with properties is not, so
 * `server` alongside `server.name` would add a line that says nothing. The
 * exception is a required container whose children are all optional: `nics` is
 * a required array of objects the document requires nothing inside, and without
 * a line for it a caller reading only `required` fields would never learn that
 * the request needs one.
 *
 * ## Why array items end at `[]`
 *
 * `nics[].subnet_id` names a field of every element. The document gives an
 * array's items no `required` of their own, so an inner field inherits whatever
 * the array was: `nics` required means the array is there, not that each element
 * carries every field.
 *
 * @param schema - the schema to walk, or a `$ref` to one.
 * @param definitions - the document's `definitions`, for resolving `$ref`s.
 * @param prefix - the path so far.
 * @param required - whether every object on the path so far required its way here.
 * @param depth - how deep this has recursed, to stop on a self-referential schema.
 */
export function flattenBody(
  schema: Schema | undefined,
  definitions: Record<string, Schema>,
  prefix: string,
  required: boolean,
  depth: number,
): BodyField[] {
  if (schema === undefined || depth > 8) return []
  if (schema.$ref !== undefined) {
    const name = schema.$ref.split('/').pop()
    return flattenBody(name === undefined ? undefined : definitions[name], definitions, prefix, required, depth + 1)
  }
  if (schema.type === 'array' && schema.items !== undefined) {
    const path = `${prefix}[]`
    const nested = flattenBody(schema.items, definitions, path, required, depth + 1)
    const own = enumOf(schema)
    if (nested.length > 0) {
      // The container line, only when the array itself is required and none of
      // its children carry that requirement — otherwise the children say it.
      return required && !nested.some(field => field.required)
        ? [{ path, type: 'array<object>', required: true, description: brief(schema.description), ...(own === undefined ? {} : { enum: own }) }, ...nested]
        : nested
    }
    // **The items' enum, not the array's.** An array's own `enum` would name
    // whole arrays; what a caller needs is what each element may hold, which
    // the document states on `items`.
    const element = enumOf(schema.items)
    return [{
      path,
      type: `array<${schema.items.type ?? 'string'}>`,
      required,
      description: brief(schema.description),
      ...(element === undefined ? {} : { enum: element }),
    }]
  }
  if (schema.properties !== undefined) {
    const owns = new Set(schema.required ?? [])
    return Object.entries(schema.properties).flatMap(([key, child]): BodyField[] => {
      const path = prefix === '' ? key : `${prefix}.${key}`
      const nested = flattenBody(child, definitions, path, required && owns.has(key), depth + 1)
      if (nested.length > 0) {
        // Same rule as an array: the object's own line appears only when it is
        // required and nothing inside it is.
        const own = enumOf(child)
        return required && owns.has(key) && !nested.some(field => field.required)
          ? [{ path, type: 'object', required: true, description: brief(child.description), ...(own === undefined ? {} : { enum: own }) }, ...nested]
          : nested
      }
      const values = enumOf(child)
      return [{
        path,
        type: child.type ?? 'string',
        required: required && owns.has(key),
        description: brief(child.description),
        ...(values === undefined ? {} : { enum: values }),
      }]
    })
  }
  return []
}
/**
 * One parameter.
 *
 * **Not a `Schema`**: a schema's `required` is a list of property names, while a
 * parameter's is whether the caller must send it. The names are the document's
 * and they mean different things.
 */
interface SwaggerParam {
  readonly $ref?: string
  readonly name?: string
  readonly in?: string
  readonly required?: boolean
  readonly type?: string
  readonly description?: string
  readonly schema?: Schema
  /**
   * The enum stated on the parameter itself, as Swagger 2.0 does.
   *
   * Listed so the parameter reads as a schema to {@link enumOf}; OpenAPI 3
   * carries the same fact under `schema`.
   */
  readonly enum?: readonly unknown[]
}

/** One parameter, resolved against the document's shared parameter list. */
function resolveParam(raw: SwaggerParam, shared: Record<string, SwaggerParam>): SwaggerParam {
  if (raw.$ref === undefined) return raw
  const name = raw.$ref.split('/').pop()
  // A ref that resolves to nothing is kept, because dropping it would hide a
  // parameter the request may still need.
  return (name === undefined ? undefined : shared[name]) ?? raw
}

/**
 * The one API's document.
 *
 * @param host - the catalogue host; it is a deployment detail, so the caller
 *   that knows it passes it rather than this module holding a second copy.
 */
export async function apiDocument(
  credentials: CloudCredentials,
  host: string,
  productshort: string,
  apiName: string,
): Promise<unknown> {
  const query = new URLSearchParams({ productshort, name: apiName })
  const response = await signedRequest({
    credentials,
    method: 'GET',
    url: `${host}/v3/apis/detail?${query.toString()}`,
    headers: { 'X-Language': 'zh-cn' },
  })
  if (!response.ok) throw refusalFor(response.status, response.body)
  return response.body
}

/**
 * The contract of one API, flattened.
 *
 * @param document - the swagger `apiDocument` answered, so a caller that wanted
 *   both shapes pays for a single request.
 */
export function contractFrom(document: unknown, productshort: string, apiName: string): Contract {
  const body = document as
    {
      name?: unknown
      summary?: unknown
      host?: unknown
      base_path?: unknown
      paths?: Record<string, Record<string, { parameters?: unknown }>>
      /**
       * The shared parameter list, in either dialect.
       *
       * **Swagger 2.0 files it at the document's top level; OpenAPI 3 nests it
       * under `components`.** Measured, the catalogue uses both — `ECS` at the
       * top level and `CONFIG` under `components` — and reading only the first
       * left every `$ref` unresolved, which surfaces as a contract whose
       * parameters are all `{name:'body', in:'query'}` placeholders.
       */
      parameters?: Record<string, SwaggerParam>
      components?: { readonly parameters?: Record<string, SwaggerParam> }
      definitions?: Record<string, Schema>
    } | null
  if (body === null || body === undefined) {
    throw new ToolRefusal('UNKNOWN_OPERATION', `the catalogue returned nothing for \`${productshort}/${apiName}\``)
  }
  const definitions = body.definitions ?? {}
  const shared = { ...body.components?.parameters, ...body.parameters }
  const operations: ContractOperation[] = []
  for (const [path, methods] of Object.entries(body.paths ?? {})) {
    for (const [method, operation] of Object.entries(methods ?? {})) {
      // The document also files non-method keys under a path; only the HTTP
      // verbs describe a call.
      if (!['get', 'post', 'put', 'delete', 'patch', 'head'].includes(method.toLowerCase())) continue
      const declared = Array.isArray(operation.parameters) ? operation.parameters : []
      const params = declared.map((entry) => {
        const p = resolveParam(entry as SwaggerParam, shared)
        const where = p.in ?? 'query'
        const fields = where === 'body' ? flattenBody(p.schema, definitions, '', true, 0) : undefined
        // **Swagger 2.0 keeps a query or path parameter's enum on the
        // parameter; OpenAPI 3 nests it under `schema`.** Both dialects reach
        // here, and a document whose enum was stated in the dialect this line
        // missed would render as the description-only parameter that started
        // this.
        const values = enumOf({ ...p.schema, ...p } as Schema)
        return {
          name: typeof p.name === 'string' ? p.name : 'body',
          in: where,
          type: p.schema?.type ?? p.type ?? 'string',
          required: p.required === true,
          description: brief(p.description),
          ...(values === undefined ? {} : { enum: values }),
          ...(fields === undefined || fields.length === 0 ? {} : { fields }),
        } satisfies ContractParam
      })
      operations.push({
        method: method.toUpperCase(),
        path,
        requiredParams: params.filter(p => p.required),
        optionalParams: params.filter(p => !p.required),
      })
    }
  }
  return {
    name: typeof body.name === 'string' ? body.name : apiName,
    summary: brief(body.summary),
    host: typeof body.host === 'string' ? body.host : '',
    basePath: typeof body.base_path === 'string' ? body.base_path : '',
    operations,
  }
}

