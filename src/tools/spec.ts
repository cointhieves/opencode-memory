/**
 * Host-neutral tool definitions.
 *
 * Every memory tool is declared once as a ToolSpec: name, description, flat
 * argument list and an execute function returning text. Each host adapter
 * renders the same spec into its own tool format (OpenCode 1.x: zod via
 * `tool()`; OpenCode 2.x: JSON Schema via `ctx.tool.transform`), so tool
 * names, descriptions and behavior cannot drift between hosts.
 *
 * Arguments are deliberately limited to what the tools need: optional or
 * required strings (optionally an enum), numbers and booleans.
 */

export type ArgSpec =
  | { type: "string"; description: string; optional?: boolean; enum?: readonly string[] }
  | { type: "number"; description: string; optional?: boolean }
  | { type: "boolean"; description: string; optional?: boolean }

/** The TypeScript value type of one argument spec */
type ArgValue<S> = S extends { type: "string"; enum: readonly (infer E)[] }
  ? E
  : S extends { type: "string" }
    ? string
    : S extends { type: "number" }
      ? number
      : boolean

/** Typed `args` object for an execute function, derived from its spec */
export type InferArgs<A extends Record<string, ArgSpec>> = {
  [K in keyof A]: A[K] extends { optional: true } ? ArgValue<A[K]> | undefined : ArgValue<A[K]>
}

/** What a tool learns about the call it is serving */
export interface ToolCallContext {
  sessionID: string
}

export interface ToolSpec<A extends Record<string, ArgSpec> = Record<string, ArgSpec>> {
  name: string
  description: string
  args: A
  execute(args: InferArgs<A>, context: ToolCallContext): Promise<string>
}

/**
 * Declare a tool. The `const` type parameter keeps literal enum values, so
 * execute() receives precisely typed args (e.g. "start" | "status" | "cancel").
 */
export function defineTool<const A extends Record<string, ArgSpec>>(spec: ToolSpec<A>): ToolSpec {
  return spec as unknown as ToolSpec
}

/** JSON Schema for a spec's arguments (used by the OpenCode 2.x host) */
export function toJsonSchema(args: Record<string, ArgSpec>): Record<string, unknown> {
  const properties: Record<string, unknown> = {}
  const required: string[] = []
  for (const [name, arg] of Object.entries(args)) {
    const prop: Record<string, unknown> = { type: arg.type, description: arg.description }
    if (arg.type === "string" && arg.enum) prop["enum"] = [...arg.enum]
    properties[name] = prop
    if (!arg.optional) required.push(name)
  }
  return { type: "object", properties, required, additionalProperties: false }
}
