import { relative } from "node:path"
import { searchPithArtifact, slicePithArtifact } from "../tools/pith-condenser.ts"
import type { WorkspacePolicy } from "../workspace/policy.ts"

export interface CodeModeFcgFindResult {
  readonly symbol: string
  readonly kind: string
  readonly path: string
  readonly line: number
  readonly column?: number
}

export interface CodeModeFcgFindOptions {
  readonly kind?: string
  readonly pathPrefix?: string
  readonly compact?: boolean
  readonly exact?: boolean
  readonly limit?: number
  readonly maxTokens?: number
}

export interface CodeModeFcgOutlineOptions {
  readonly depth?: 1 | 2
  readonly compact?: boolean
  readonly maxTokens?: number
}

export interface CodeModeFcgImpactOptions {
  readonly direction?: "callers" | "callees" | "both"
  readonly includeTests?: boolean
  readonly maxHops?: number
  readonly bundle?: boolean
  readonly maxTokens?: number
}

export interface CodeModeFcgImpactResult {
  readonly symbol: string
  readonly callers: readonly { readonly symbol: string; readonly path: string; readonly line: number }[]
  readonly callees?: readonly { readonly symbol: string; readonly path: string; readonly line: number }[]
  readonly totalCallers: number
  readonly bundleText?: string
}

export interface CodeModeFcgSliceOptions {
  readonly contextLines?: number
  readonly maxTokens?: number
}

export interface CodeModeFcgPlanOptions {
  readonly hops?: number
  readonly includeTests?: boolean
  readonly maxTokens?: number
}

export interface CodeModeFcgAuditOptions {
  readonly pathPrefix?: string
  readonly includeTests?: boolean
  readonly limit?: number
  readonly maxTokens?: number
}

export interface CodeModeFcgClonesOptions {
  readonly pathPrefix?: string
  readonly minNodes?: number
  readonly limit?: number
  readonly maxTokens?: number
}

export interface CodeModeFcgQueryOptions {
  readonly pathPrefix?: string
  readonly limit?: number
  readonly maxTokens?: number
}

export interface CodeModeFcgExploreResult {
  readonly query: string
  readonly text: string
  readonly truncated?: boolean
}

export interface CodeModeFcgDiffOptions {
  readonly paths?: readonly string[]
  readonly ref?: string
  readonly context?: number
  readonly summary?: boolean
  readonly maxTokens?: number
}

export interface CodeModeFcgReviewOptions {
  readonly ref?: string
  readonly hops?: number
  readonly markdown?: boolean
}

export interface CodeModeFcgRefsOptions {
  readonly pathPrefix?: string
  readonly access?: "all" | "write" | "read" | "decl"
  readonly limit?: number
  readonly maxTokens?: number
}

export interface CodeModeFcgConflictsOptions {
  readonly paths?: readonly string[]
  readonly context?: number
  readonly maxTokens?: number
}

export interface CodeModeFcgOverlapOptions {
  readonly peer?: string
  readonly includeTests?: boolean
  readonly maxTokens?: number
}

export interface CodeModeFcgDeadOptions {
  readonly exportedOnly?: boolean
  readonly limit?: number
}

export interface CodeModeFcgCyclesOptions {
  readonly limit?: number
}

export type CodeModeFcgEditOpKind = "replace" | "insert-before" | "insert-after" | "delete"

export interface CodeModeFcgEditOp {
  readonly target: string
  readonly op: CodeModeFcgEditOpKind
  readonly body?: string
  readonly expected_hash?: string
}

export interface CodeModeFcgEditBatchResult {
  readonly applied: false
  readonly totalOps: number
  readonly diff: string
  readonly diagnostics?: string | null
}

export interface CodeModeLspLocation {
  readonly path: string
  readonly line: number
  readonly col: number
  readonly end_line: number
  readonly end_col: number
}

export interface CodeModeLspRange {
  readonly start_line: number
  readonly start_col: number
  readonly end_line: number
  readonly end_col: number
}

export interface CodeModeLspHover {
  readonly markdown: string
  readonly range?: CodeModeLspRange
}

export interface CodeModeLspDiagnostic {
  readonly path: string
  readonly line: number
  readonly col: number
  readonly end_line: number
  readonly end_col: number
  readonly severity: string
  readonly code?: string
  readonly source?: string
  readonly message: string
}

export interface CodeModeLspSymbol {
  readonly name: string
  readonly kind: string
  readonly detail?: string
  readonly path: string
  readonly line: number
  readonly col: number
  readonly end_line: number
  readonly end_col: number
  readonly children?: readonly CodeModeLspSymbol[]
}

export interface CodeModeLspCallItem {
  readonly name: string
  readonly kind: string
  readonly detail?: string
  readonly path: string
  readonly line: number
  readonly col: number
}

export interface CodeModeLspCallHierarchy {
  readonly target: CodeModeLspCallItem | null
  readonly incoming: readonly CodeModeLspCallItem[]
  readonly outgoing: readonly CodeModeLspCallItem[]
}

export interface CodeModeLspRenameFilePreview {
  readonly path: string
  readonly edit_count: number
  readonly old_hash: string
  readonly new_hash: string
  readonly diff: string
}

export interface CodeModeLspRenamePreview {
  readonly new_name: string
  readonly applied: boolean
  readonly total_files: number
  readonly total_edits: number
  readonly files: readonly CodeModeLspRenameFilePreview[]
}

export interface CodeModeLspServerStatus {
  readonly language: string
  readonly server: string
  readonly available: boolean
  readonly running: boolean
  readonly binary?: string
  readonly pid?: number
  readonly last_error?: string
}

export interface CodeModeLspStatus {
  readonly root: string
  readonly servers: readonly CodeModeLspServerStatus[]
}

export interface CodeModeBufferSummary {
  readonly id: string
  readonly kind: string
  readonly label: string
  readonly path?: string
  readonly tokens?: number
}

export interface CodeModePatchProposal {
  readonly kind: "patch"
  readonly path: string
  readonly content: string
  readonly rationale: string
  readonly requiresApproval: true
}

export interface CodeModeCommandProposal {
  readonly kind: "command"
  readonly program: string
  readonly args: readonly string[]
  readonly rationale: string
  readonly requiresApproval: true
}

export type CodeModeProposal = CodeModePatchProposal | CodeModeCommandProposal

export interface CodeModeSDK {
  readonly fcg: {
    find(query: string, options?: CodeModeFcgFindOptions): Promise<readonly CodeModeFcgFindResult[]>
    outline(paths: readonly string[], options?: CodeModeFcgOutlineOptions): Promise<unknown>
    explore(query: string, options?: { readonly pathPrefix?: string; readonly maxEntries?: number; readonly hops?: number; readonly includeTests?: boolean; readonly maxTokens?: number }): Promise<CodeModeFcgExploreResult>
    impact(symbol: string, options?: CodeModeFcgImpactOptions): Promise<CodeModeFcgImpactResult>
    slice(path: string, startLine: number, endLine: number): Promise<string>
    sliceMany(spans: readonly string[], options?: CodeModeFcgSliceOptions): Promise<string>
    trace(fromSymbol: string, toSymbol: string, options?: { readonly maxDepth?: number }): Promise<readonly string[]>
    plan(target: string, options?: CodeModeFcgPlanOptions): Promise<unknown>
    audit(options?: CodeModeFcgAuditOptions): Promise<unknown>
    clones(options?: CodeModeFcgClonesOptions): Promise<unknown>
    query(pattern: string, options?: CodeModeFcgQueryOptions): Promise<unknown>
    affected(ref?: string): Promise<readonly string[]>
    diff(options?: CodeModeFcgDiffOptions): Promise<unknown>
    review(options?: CodeModeFcgReviewOptions): Promise<unknown>
    refs(target: string, options?: CodeModeFcgRefsOptions): Promise<unknown>
    conflicts(options?: CodeModeFcgConflictsOptions): Promise<unknown>
    overlap(options?: CodeModeFcgOverlapOptions): Promise<unknown>
    stats(): Promise<unknown>
    dead(options?: CodeModeFcgDeadOptions): Promise<unknown>
    cycles(options?: CodeModeFcgCyclesOptions): Promise<unknown>
    boundaries(): Promise<unknown>
    editBatch(ops: readonly CodeModeFcgEditOp[], options?: { readonly check?: boolean; readonly force?: boolean }): Promise<CodeModeFcgEditBatchResult>
  }
  readonly lsp: {
    status(): Promise<CodeModeLspStatus>
    definition(path: string, line: number, col: number): Promise<readonly CodeModeLspLocation[]>
    references(path: string, line: number, col: number, options?: { readonly includeDeclaration?: boolean }): Promise<readonly CodeModeLspLocation[]>
    hover(path: string, line: number, col: number): Promise<CodeModeLspHover | null>
    diagnostics(path: string): Promise<readonly CodeModeLspDiagnostic[]>
    symbols(path: string): Promise<readonly CodeModeLspSymbol[]>
    callHierarchy(path: string, line: number, col: number, direction?: "incoming" | "outgoing" | "both"): Promise<CodeModeLspCallHierarchy>
    renamePreview(path: string, line: number, col: number, newName: string): Promise<CodeModeLspRenamePreview>
  }
  readonly buffers: {
    list(): Promise<readonly CodeModeBufferSummary[]>
    read(id: string): Promise<string>
    proposePatch(path: string, content: string, rationale: string): Promise<{ readonly queued: true; readonly proposalIndex: number }>
  }
  readonly tests: {
    runAffected(options?: { readonly ref?: string }): Promise<{ readonly ok: boolean; readonly summary: string; readonly failedFiles?: readonly string[] }>
  }
  readonly preview: {
    snapshot(): Promise<{ readonly url?: string; readonly title?: string; readonly consoleErrorCount: number; readonly networkErrorCount: number }>
  }
  readonly worktree: {
    proposeCommand(program: string, args: readonly string[], rationale: string): Promise<{ readonly queued: true; readonly proposalIndex: number }>
  }
  readonly pith: {
    slice(artifactId: string, options?: { readonly start?: number; readonly lines?: number; readonly budgetBytes?: number }): Promise<string | null>
    search(artifactId: string, query: string, options?: { readonly max?: number; readonly budgetBytes?: number }): Promise<string | null>
  }
}

export interface CodeModeHostHandlers {
  readonly fcgFind?: (query: string, options?: CodeModeFcgFindOptions, signal?: AbortSignal) => Promise<readonly CodeModeFcgFindResult[]>
  readonly fcgOutline?: (paths: readonly string[], options?: CodeModeFcgOutlineOptions, signal?: AbortSignal) => Promise<unknown>
  readonly fcgExplore?: (
    query: string,
    options?: {
      readonly pathPrefix?: string
      readonly maxEntries?: number
      readonly hops?: number
      readonly includeTests?: boolean
      readonly maxTokens?: number
    },
    signal?: AbortSignal,
  ) => Promise<CodeModeFcgExploreResult>
  readonly fcgImpact?: (symbol: string, options?: CodeModeFcgImpactOptions, signal?: AbortSignal) => Promise<CodeModeFcgImpactResult>
  readonly fcgSlice?: (path: string, startLine: number, endLine: number, signal?: AbortSignal) => Promise<string>
  readonly fcgSliceMany?: (spans: readonly string[], options?: CodeModeFcgSliceOptions, signal?: AbortSignal) => Promise<string>
  readonly fcgTrace?: (fromSymbol: string, toSymbol: string, options?: { readonly maxDepth?: number }, signal?: AbortSignal) => Promise<readonly string[]>
  readonly fcgPlan?: (target: string, options?: CodeModeFcgPlanOptions, signal?: AbortSignal) => Promise<unknown>
  readonly fcgAudit?: (options?: CodeModeFcgAuditOptions, signal?: AbortSignal) => Promise<unknown>
  readonly fcgClones?: (options?: CodeModeFcgClonesOptions, signal?: AbortSignal) => Promise<unknown>
  readonly fcgQuery?: (pattern: string, options?: CodeModeFcgQueryOptions, signal?: AbortSignal) => Promise<unknown>
  readonly fcgAffected?: (ref?: string, signal?: AbortSignal) => Promise<readonly string[]>
  readonly fcgDiff?: (options?: CodeModeFcgDiffOptions, signal?: AbortSignal) => Promise<unknown>
  readonly fcgReview?: (options?: CodeModeFcgReviewOptions, signal?: AbortSignal) => Promise<unknown>
  readonly fcgRefs?: (target: string, options?: CodeModeFcgRefsOptions, signal?: AbortSignal) => Promise<unknown>
  readonly fcgConflicts?: (options?: CodeModeFcgConflictsOptions, signal?: AbortSignal) => Promise<unknown>
  readonly fcgOverlap?: (options?: CodeModeFcgOverlapOptions, signal?: AbortSignal) => Promise<unknown>
  readonly fcgStats?: (signal?: AbortSignal) => Promise<unknown>
  readonly fcgDead?: (options?: CodeModeFcgDeadOptions, signal?: AbortSignal) => Promise<unknown>
  readonly fcgCycles?: (options?: CodeModeFcgCyclesOptions, signal?: AbortSignal) => Promise<unknown>
  readonly fcgBoundaries?: (signal?: AbortSignal) => Promise<unknown>
  readonly fcgEditBatch?: (
    ops: readonly CodeModeFcgEditOp[],
    options?: { readonly check?: boolean; readonly force?: boolean },
    signal?: AbortSignal,
  ) => Promise<CodeModeFcgEditBatchResult>
  readonly lspStatus?: (signal?: AbortSignal) => Promise<CodeModeLspStatus>
  readonly lspDefinition?: (path: string, line: number, col: number, signal?: AbortSignal) => Promise<readonly CodeModeLspLocation[]>
  readonly lspReferences?: (
    path: string,
    line: number,
    col: number,
    options?: { readonly includeDeclaration?: boolean },
    signal?: AbortSignal,
  ) => Promise<readonly CodeModeLspLocation[]>
  readonly lspHover?: (path: string, line: number, col: number, signal?: AbortSignal) => Promise<CodeModeLspHover | null>
  readonly lspDiagnostics?: (path: string, signal?: AbortSignal) => Promise<readonly CodeModeLspDiagnostic[]>
  readonly lspSymbols?: (path: string, signal?: AbortSignal) => Promise<readonly CodeModeLspSymbol[]>
  readonly lspCallHierarchy?: (
    path: string,
    line: number,
    col: number,
    direction?: "incoming" | "outgoing" | "both",
    signal?: AbortSignal,
  ) => Promise<CodeModeLspCallHierarchy>
  readonly lspRenamePreview?: (
    path: string,
    line: number,
    col: number,
    newName: string,
    signal?: AbortSignal,
  ) => Promise<CodeModeLspRenamePreview>
  readonly buffersList?: () => Promise<readonly CodeModeBufferSummary[]>
  readonly buffersRead?: (id: string) => Promise<string>
  readonly testsRunAffected?: (options?: { readonly ref?: string }) => Promise<{ readonly ok: boolean; readonly summary: string; readonly failedFiles?: readonly string[] }>
  readonly previewSnapshot?: () => Promise<{ readonly url?: string; readonly title?: string; readonly consoleErrorCount: number; readonly networkErrorCount: number }>
  readonly pithSlice?: (artifactId: string, options?: { readonly start?: number; readonly lines?: number; readonly budgetBytes?: number }) => Promise<string | null>
  readonly pithSearch?: (artifactId: string, query: string, options?: { readonly max?: number; readonly budgetBytes?: number }) => Promise<string | null>
}

/**
 * TypeScript declarations injected into agent prompts when Code-Mode is available.
 */
export const CODE_MODE_SDK_DTS = `type Loc={path:string;line:number;col:number;end_line:number;end_col:number};
type CallItem={name:string;kind:string;detail?:string;path:string;line:number;col:number};
type Q={queued:true;proposalIndex:number};
type U=Promise<unknown>;
declare const sdk:{
fcg:{
find(q:string,o?:{kind?:string;pathPrefix?:string;compact?:boolean;exact?:boolean;limit?:number;maxTokens?:number}):Promise<{symbol:string;kind:string;path:string;line:number;column?:number}[]>;
outline(p:string[],o?:{depth?:1|2;compact?:boolean;maxTokens?:number}):U;
explore(q:string,o?:{pathPrefix?:string;maxEntries?:number;hops?:number;includeTests?:boolean;maxTokens?:number}):Promise<{query:string;text:string;truncated?:boolean}>;
impact(s:string,o?:{direction?:"callers"|"callees"|"both";includeTests?:boolean;maxHops?:number;bundle?:boolean;maxTokens?:number}):Promise<{symbol:string;callers:{symbol:string;path:string;line:number}[];callees?:{symbol:string;path:string;line:number}[];totalCallers:number;bundleText?:string}>;
slice(p:string,a:number,b:number):Promise<string>;
sliceMany(s:string[],o?:{contextLines?:number;maxTokens?:number}):Promise<string>;
trace(a:string,b:string,o?:{maxDepth?:number}):Promise<string[]>;
plan(t:string,o?:{hops?:number;includeTests?:boolean;maxTokens?:number}):U;
audit(o?:{pathPrefix?:string;includeTests?:boolean;limit?:number;maxTokens?:number}):U;
clones(o?:{pathPrefix?:string;minNodes?:number;limit?:number;maxTokens?:number}):U;
query(pat:string,o?:{pathPrefix?:string;limit?:number;maxTokens?:number}):U;
affected(r?:string):Promise<string[]>;
diff(o?:{paths?:string[];ref?:string;context?:number;summary?:boolean;maxTokens?:number}):U;
review(o?:{ref?:string;hops?:number;markdown?:boolean}):U;
refs(t:string,o?:{pathPrefix?:string;access?:"all"|"write"|"read"|"decl";limit?:number;maxTokens?:number}):U;
conflicts(o?:{paths?:string[];context?:number;maxTokens?:number}):U;
overlap(o?:{peer?:string;includeTests?:boolean;maxTokens?:number}):U;
stats():U;
dead(o?:{exportedOnly?:boolean;limit?:number}):U;
cycles(o?:{limit?:number}):U;
boundaries():U;
editBatch(ops:{target:string;op:"replace"|"insert-before"|"insert-after"|"delete";body?:string;expected_hash?:string}[],o?:{check?:boolean;force?:boolean}):Promise<{applied:false;totalOps:number;diff:string;diagnostics?:string|null}>;
};
lsp: {
status():Promise<{root:string;servers:{language:string;server:string;available:boolean;running:boolean;binary?:string;pid?:number;last_error?:string}[]}>;
definition(p:string,l:number,c:number):Promise<Loc[]>;
references(p:string,l:number,c:number,o?:{includeDeclaration?:boolean}):Promise<Loc[]>;
hover(p:string,l:number,c:number):Promise<{markdown:string;range?:{start_line:number;start_col:number;end_line:number;end_col:number}}|null>;
diagnostics(p:string):Promise<(Loc&{severity:string;code?:string;source?:string;message:string})[]>;
symbols(p:string):Promise<(Loc&{name:string;kind:string;detail?:string})[]>;
callHierarchy(p:string,l:number,c:number,d?:"incoming"|"outgoing"|"both"):Promise<{target:CallItem|null;incoming:CallItem[];outgoing:CallItem[]}>;
renamePreview(p:string,l:number,c:number,n:string):Promise<{new_name:string;applied:boolean;total_files:number;total_edits:number;files:{path:string;edit_count:number;old_hash:string;new_hash:string;diff:string}[]}>;
};
buffers:{list():Promise<{id:string;kind:string;label:string;path?:string;tokens?:number}[]>;read(id:string):Promise<string>;proposePatch(p:string,c:string,r:string):Promise<Q>};
tests:{runAffected(o?:{ref?:string}):Promise<{ok:boolean;summary:string;failedFiles?:string[]}>};
preview:{snapshot():Promise<{url?:string;title?:string;consoleErrorCount:number;networkErrorCount:number}>};
worktree:{proposeCommand(p:string,a:string[],r:string):Promise<Q>};
pith:{slice(id:string,o?:{start?:number;lines?:number;budgetBytes?:number}):Promise<string|null>;search(id:string,q:string,o?:{max?:number;budgetBytes?:number}):Promise<string|null>};
};`

export async function dispatchCodeModeRpc(
  method: string,
  params: readonly unknown[],
  policy: WorkspacePolicy,
  handlers: CodeModeHostHandlers,
  proposals: CodeModeProposal[],
  signal?: AbortSignal,
): Promise<unknown> {
  if (signal?.aborted) {
    throw new Error("CODEMODE_TIMEOUT: RPC aborted")
  }
  switch (method) {
    case "fcg.find": {
      const query = requireSafeText(params[0], "query", 512)
      let pathPrefix: string | undefined
      if (isRecord(params[1]) && params[1].pathPrefix !== undefined) {
        pathPrefix = optionalSafeOption(params[1].pathPrefix, "pathPrefix", 512)
        if (pathPrefix !== undefined) assertNotSensitivePath(pathPrefix)
      }
      const opts: CodeModeFcgFindOptions | undefined = isRecord(params[1])
        ? {
            kind: optionalSafeOption(params[1].kind, "kind", 64),
            pathPrefix,
            compact: typeof params[1].compact === "boolean" ? params[1].compact : undefined,
            exact: typeof params[1].exact === "boolean" ? params[1].exact : undefined,
            limit: optionalInt(params[1].limit, 1, 200),
            maxTokens: optionalInt(params[1].maxTokens, 100, 16_000),
          }
        : undefined
      return handlers.fcgFind ? handlers.fcgFind(query, opts, signal) : []
    }
    case "fcg.outline": {
      if (!Array.isArray(params[0]) || params[0].length === 0 || params[0].length > 10) {
        throw new RangeError("outline expects 1 to 10 paths")
      }
      const paths: string[] = []
      for (const rawPath of params[0]) {
        const p = requireSafeText(rawPath, "path", 1024)
        await assertConfinedReadPath(policy, p)
        paths.push(p)
      }
      const opts: CodeModeFcgOutlineOptions | undefined = isRecord(params[1])
        ? {
            depth: params[1].depth === 1 || params[1].depth === 2 ? params[1].depth : undefined,
            compact: typeof params[1].compact === "boolean" ? params[1].compact : undefined,
            maxTokens: optionalInt(params[1].maxTokens, 100, 16_000),
          }
        : undefined
      return handlers.fcgOutline ? handlers.fcgOutline(paths, opts, signal) : []
    }
    case "fcg.explore": {
      const query = requireSafeText(params[0], "query", 512)
      let pathPrefix: string | undefined
      if (isRecord(params[1]) && params[1].pathPrefix !== undefined) {
        pathPrefix = optionalSafeOption(params[1].pathPrefix, "pathPrefix", 512)
        if (pathPrefix !== undefined) assertNotSensitivePath(pathPrefix)
      }
      const opts = isRecord(params[1])
        ? {
            pathPrefix,
            maxEntries: optionalInt(params[1].maxEntries, 1, 8),
            hops: optionalInt(params[1].hops, 1, 3),
            includeTests: typeof params[1].includeTests === "boolean" ? params[1].includeTests : undefined,
            maxTokens: optionalInt(params[1].maxTokens, 100, 32_000),
          }
        : undefined
      if (!handlers.fcgExplore) return { query, text: "", truncated: false }
      const explored = await handlers.fcgExplore(query, opts, signal)
      return { ...explored, text: capReadText(explored.text) }
    }
    case "fcg.editBatch": {
      if (!Array.isArray(params[0]) || params[0].length === 0 || params[0].length > MAX_EDIT_BATCH_OPS) {
        throw new RangeError(`editBatch expects 1 to at most ${MAX_EDIT_BATCH_OPS} ops`)
      }
      const ops: CodeModeFcgEditOp[] = []
      for (const raw of params[0]) {
        if (!isRecord(raw)) throw new TypeError("each editBatch op must be an object")
        const target = requireSafeText(raw.target, "target", 1024)
        const targetPath = target.split("#")[0]?.split(":")[0] ?? target
        await assertConfinedReadPath(policy, targetPath)
        const op = requireEditOpKind(raw.op)
        const body = raw.body === undefined ? undefined : requireString(raw.body, "body", 256 * 1024)
        const expected_hash = raw.expected_hash === undefined ? undefined : requireSafeText(raw.expected_hash, "expected_hash", 128)
        ops.push({ target, op, body, expected_hash })
      }
      if (Buffer.byteLength(JSON.stringify(ops), "utf8") > MAX_EDIT_BATCH_BYTES) {
        throw new RangeError(`editBatch payload exceeds ${MAX_EDIT_BATCH_BYTES} bytes`)
      }
      const opts = isRecord(params[1])
        ? {
            check: typeof params[1].check === "boolean" ? params[1].check : undefined,
            force: typeof params[1].force === "boolean" ? params[1].force : undefined,
          }
        : undefined
      if (!handlers.fcgEditBatch) {
        return { applied: false, totalOps: ops.length, diff: "", diagnostics: null }
      }
      const batch = await handlers.fcgEditBatch(ops, opts, signal)
      return { ...batch, applied: false, diff: capReadText(batch.diff) }
    }
    case "fcg.impact": {
      const symbol = requireSafeText(params[0], "symbol", 512)
      const opts: CodeModeFcgImpactOptions | undefined = isRecord(params[1])
        ? {
            direction: params[1].direction === undefined ? undefined : requireImpactDirection(params[1].direction),
            includeTests: typeof params[1].includeTests === "boolean" ? params[1].includeTests : undefined,
            maxHops: optionalInt(params[1].maxHops, 1, 16),
            bundle: typeof params[1].bundle === "boolean" ? params[1].bundle : undefined,
            maxTokens: optionalInt(params[1].maxTokens, 100, 16_000),
          }
        : undefined
      if (!handlers.fcgImpact) return { symbol, callers: [], totalCallers: 0 }
      const result = await handlers.fcgImpact(symbol, opts, signal)
      return result.bundleText !== undefined
        ? { ...result, bundleText: capReadText(result.bundleText) }
        : result
    }
    case "fcg.slice": {
      const path = requireSafeText(params[0], "path", 1024)
      await assertConfinedReadPath(policy, path)
      const startLine = requireInt(params[1], 1, 1_000_000, "startLine")
      const endLine = requireInt(params[2], startLine, 1_000_000, "endLine")
      if (handlers.fcgSlice) return capReadText(await handlers.fcgSlice(path, startLine, endLine, signal))
      const content = await policy.read(path)
      return capReadText(content.split("\n").slice(startLine - 1, endLine).join("\n"))
    }
    case "fcg.sliceMany": {
      if (!Array.isArray(params[0]) || params[0].length === 0 || params[0].length > 8) {
        throw new RangeError("sliceMany expects 1 to 8 spans")
      }
      const spans: string[] = []
      for (const rawSpan of params[0]) {
        const span = requireSafeText(rawSpan, "span", 1088)
        if (span.includes("/") || span.includes("\\") || span.includes(":") || span.includes("#")) {
          const filePart = span.split("#")[0]?.split(":")[0] ?? ""
          if (filePart.length > 0) await assertConfinedReadPath(policy, filePart)
        }
        spans.push(span)
      }
      const opts: CodeModeFcgSliceOptions | undefined = isRecord(params[1])
        ? {
            contextLines: optionalInt(params[1].contextLines, 0, 10),
            maxTokens: optionalInt(params[1].maxTokens, 100, 16_000),
          }
        : undefined
      if (!handlers.fcgSliceMany) return ""
      return capReadText(await handlers.fcgSliceMany(spans, opts, signal))
    }
    case "fcg.trace": {
      const fromSymbol = requireSafeText(params[0], "fromSymbol", 512)
      const toSymbol = requireSafeText(params[1], "toSymbol", 512)
      const opts = isRecord(params[2]) ? { maxDepth: optionalInt(params[2].maxDepth, 1, 12) } : undefined
      return handlers.fcgTrace ? handlers.fcgTrace(fromSymbol, toSymbol, opts, signal) : []
    }
    case "fcg.plan": {
      const target = requireSafeText(params[0], "target", 512)
      const opts: CodeModeFcgPlanOptions | undefined = isRecord(params[1])
        ? {
            hops: optionalInt(params[1].hops, 1, 3),
            includeTests: typeof params[1].includeTests === "boolean" ? params[1].includeTests : undefined,
            maxTokens: optionalInt(params[1].maxTokens, 100, 16_000),
          }
        : undefined
      return handlers.fcgPlan ? handlers.fcgPlan(target, opts, signal) : {}
    }
    case "fcg.audit": {
      let pathPrefix: string | undefined
      if (isRecord(params[0]) && params[0].pathPrefix !== undefined) {
        pathPrefix = optionalSafeOption(params[0].pathPrefix, "pathPrefix", 512)
        if (pathPrefix !== undefined) assertNotSensitivePath(pathPrefix)
      }
      const opts: CodeModeFcgAuditOptions | undefined = isRecord(params[0])
        ? {
            pathPrefix,
            includeTests: typeof params[0].includeTests === "boolean" ? params[0].includeTests : undefined,
            limit: optionalInt(params[0].limit, 1, 512),
            maxTokens: optionalInt(params[0].maxTokens, 64, 32_000),
          }
        : undefined
      return handlers.fcgAudit ? handlers.fcgAudit(opts, signal) : {}
    }
    case "fcg.clones": {
      let pathPrefix: string | undefined
      if (isRecord(params[0]) && params[0].pathPrefix !== undefined) {
        pathPrefix = optionalSafeOption(params[0].pathPrefix, "pathPrefix", 512)
        if (pathPrefix !== undefined) assertNotSensitivePath(pathPrefix)
      }
      const opts: CodeModeFcgClonesOptions | undefined = isRecord(params[0])
        ? {
            pathPrefix,
            minNodes: optionalInt(params[0].minNodes, 5, 500),
            limit: optionalInt(params[0].limit, 1, 200),
            maxTokens: optionalInt(params[0].maxTokens, 64, 32_000),
          }
        : undefined
      return handlers.fcgClones ? handlers.fcgClones(opts, signal) : {}
    }
    case "fcg.query": {
      const pattern = requireSafeText(params[0], "pattern", 2048)
      let pathPrefix: string | undefined
      if (isRecord(params[1]) && params[1].pathPrefix !== undefined) {
        pathPrefix = optionalSafeOption(params[1].pathPrefix, "pathPrefix", 512)
        if (pathPrefix !== undefined) assertNotSensitivePath(pathPrefix)
      }
      const opts: CodeModeFcgQueryOptions | undefined = isRecord(params[1])
        ? {
            pathPrefix,
            limit: optionalInt(params[1].limit, 1, 256),
            maxTokens: optionalInt(params[1].maxTokens, 64, 32_000),
          }
        : undefined
      return handlers.fcgQuery ? handlers.fcgQuery(pattern, opts, signal) : {}
    }
    case "fcg.affected": {
      const ref = params[0] === undefined ? undefined : optionalSafeOption(params[0], "ref", 256)
      return handlers.fcgAffected ? handlers.fcgAffected(ref, signal) : []
    }
    case "fcg.diff": {
      let paths: string[] | undefined
      if (isRecord(params[0]) && params[0].paths !== undefined) {
        if (!Array.isArray(params[0].paths) || params[0].paths.length > 32) {
          throw new RangeError("diff paths expects at most 32 entries")
        }
        paths = []
        for (const rawPath of params[0].paths) {
          const p = requireSafeText(rawPath, "path", 1024)
          await assertConfinedReadPath(policy, p)
          paths.push(p)
        }
      }
      const opts: CodeModeFcgDiffOptions | undefined = isRecord(params[0])
        ? {
            paths,
            ref: optionalSafeOption(params[0].ref, "ref", 256),
            context: optionalInt(params[0].context, 0, 10),
            summary: typeof params[0].summary === "boolean" ? params[0].summary : undefined,
            maxTokens: optionalInt(params[0].maxTokens, 100, 16_000),
          }
        : undefined
      return handlers.fcgDiff ? handlers.fcgDiff(opts, signal) : {}
    }
    case "fcg.review": {
      const opts: CodeModeFcgReviewOptions | undefined = isRecord(params[0])
        ? {
            ref: optionalSafeOption(params[0].ref, "ref", 256),
            hops: optionalInt(params[0].hops, 1, 8),
            markdown: typeof params[0].markdown === "boolean" ? params[0].markdown : undefined,
          }
        : undefined
      return handlers.fcgReview ? handlers.fcgReview(opts, signal) : {}
    }
    case "fcg.refs": {
      const target = requireSafeText(params[0], "target", 512)
      let pathPrefix: string | undefined
      if (isRecord(params[1]) && params[1].pathPrefix !== undefined) {
        pathPrefix = optionalSafeOption(params[1].pathPrefix, "pathPrefix", 512)
        if (pathPrefix !== undefined) assertNotSensitivePath(pathPrefix)
      }
      const opts: CodeModeFcgRefsOptions | undefined = isRecord(params[1])
        ? {
            pathPrefix,
            access: params[1].access === undefined ? undefined : requireRefsAccess(params[1].access),
            limit: optionalInt(params[1].limit, 1, 200),
            maxTokens: optionalInt(params[1].maxTokens, 100, 16_000),
          }
        : undefined
      return handlers.fcgRefs ? handlers.fcgRefs(target, opts, signal) : {}
    }
    case "fcg.conflicts": {
      let paths: string[] | undefined
      if (isRecord(params[0]) && params[0].paths !== undefined) {
        if (!Array.isArray(params[0].paths) || params[0].paths.length > 32) {
          throw new RangeError("conflicts paths expects at most 32 entries")
        }
        paths = []
        for (const rawPath of params[0].paths) {
          const p = requireSafeText(rawPath, "path", 1024)
          await assertConfinedReadPath(policy, p)
          paths.push(p)
        }
      }
      const opts: CodeModeFcgConflictsOptions | undefined = isRecord(params[0])
        ? {
            paths,
            context: optionalInt(params[0].context, 0, 10),
            maxTokens: optionalInt(params[0].maxTokens, 100, 16_000),
          }
        : undefined
      return handlers.fcgConflicts ? handlers.fcgConflicts(opts, signal) : {}
    }
    case "fcg.overlap": {
      let peer: string | undefined
      if (isRecord(params[0]) && params[0].peer !== undefined) {
        const rawPeer = requireSafeText(params[0].peer, "peer", 32).trim()
        if (!/^[0-9a-fA-F]{16}$/.test(rawPeer)) {
          throw new TypeError("peer must be a 16-character hex worktree ID")
        }
        peer = rawPeer
      }
      const opts: CodeModeFcgOverlapOptions | undefined = isRecord(params[0])
        ? {
            peer,
            includeTests: typeof params[0].includeTests === "boolean" ? params[0].includeTests : undefined,
            maxTokens: optionalInt(params[0].maxTokens, 100, 16_000),
          }
        : undefined
      return handlers.fcgOverlap ? handlers.fcgOverlap(opts, signal) : {}
    }
    case "fcg.stats":
      return handlers.fcgStats ? handlers.fcgStats(signal) : {}
    case "fcg.dead": {
      const opts: CodeModeFcgDeadOptions | undefined = isRecord(params[0])
        ? {
            exportedOnly: typeof params[0].exportedOnly === "boolean" ? params[0].exportedOnly : undefined,
            limit: optionalInt(params[0].limit, 1, 500),
          }
        : undefined
      return handlers.fcgDead ? handlers.fcgDead(opts, signal) : {}
    }
    case "fcg.cycles": {
      const opts: CodeModeFcgCyclesOptions | undefined = isRecord(params[0])
        ? { limit: optionalInt(params[0].limit, 1, 200) }
        : undefined
      return handlers.fcgCycles ? handlers.fcgCycles(opts, signal) : {}
    }
    case "fcg.boundaries":
      return handlers.fcgBoundaries ? handlers.fcgBoundaries(signal) : {}
    case "lsp.status":
      return handlers.lspStatus ? handlers.lspStatus(signal) : { root: "", servers: [] }
    case "lsp.definition": {
      const path = requireSafeText(params[0], "path", 1024)
      await assertConfinedReadPath(policy, path)
      const line = requireInt(params[1], 1, 1_000_000, "line")
      const col = requireInt(params[2], 1, 100_000, "col")
      return handlers.lspDefinition ? handlers.lspDefinition(path, line, col, signal) : []
    }
    case "lsp.references": {
      const path = requireSafeText(params[0], "path", 1024)
      await assertConfinedReadPath(policy, path)
      const line = requireInt(params[1], 1, 1_000_000, "line")
      const col = requireInt(params[2], 1, 100_000, "col")
      const opts = isRecord(params[3])
        ? { includeDeclaration: typeof params[3].includeDeclaration === "boolean" ? params[3].includeDeclaration : undefined }
        : undefined
      return handlers.lspReferences ? handlers.lspReferences(path, line, col, opts, signal) : []
    }
    case "lsp.hover": {
      const path = requireSafeText(params[0], "path", 1024)
      await assertConfinedReadPath(policy, path)
      const line = requireInt(params[1], 1, 1_000_000, "line")
      const col = requireInt(params[2], 1, 100_000, "col")
      if (!handlers.lspHover) return null
      const hover = await handlers.lspHover(path, line, col, signal)
      if (!hover) return null
      return { ...hover, markdown: capReadText(hover.markdown) }
    }
    case "lsp.diagnostics": {
      const path = requireSafeText(params[0], "path", 1024)
      await assertConfinedReadPath(policy, path)
      return handlers.lspDiagnostics ? handlers.lspDiagnostics(path, signal) : []
    }
    case "lsp.symbols": {
      const path = requireSafeText(params[0], "path", 1024)
      await assertConfinedReadPath(policy, path)
      return handlers.lspSymbols ? handlers.lspSymbols(path, signal) : []
    }
    case "lsp.callHierarchy": {
      const path = requireSafeText(params[0], "path", 1024)
      await assertConfinedReadPath(policy, path)
      const line = requireInt(params[1], 1, 1_000_000, "line")
      const col = requireInt(params[2], 1, 100_000, "col")
      const direction = params[3] === undefined ? "both" : requireLspDirection(params[3])
      return handlers.lspCallHierarchy
        ? handlers.lspCallHierarchy(path, line, col, direction, signal)
        : { target: null, incoming: [], outgoing: [] }
    }
    case "lsp.renamePreview": {
      const path = requireSafeText(params[0], "path", 1024)
      await assertConfinedReadPath(policy, path)
      const line = requireInt(params[1], 1, 1_000_000, "line")
      const col = requireInt(params[2], 1, 100_000, "col")
      const newName = requireSafeText(params[3], "newName", 256)
      return handlers.lspRenamePreview
        ? handlers.lspRenamePreview(path, line, col, newName, signal)
        : { new_name: newName, applied: false, total_files: 0, total_edits: 0, files: [] }
    }
    case "buffers.list":
      return handlers.buffersList ? handlers.buffersList() : []
    case "buffers.read": {
      const id = requireString(params[0], "id", 1024)
      assertNotSensitivePath(id)
      if (handlers.buffersRead) return capReadText(await handlers.buffersRead(id))
      return capReadText(await policy.read(id))
    }
    case "tests.runAffected": {
      const opts = isRecord(params[0]) ? { ref: optionalString(params[0].ref, 256) } : undefined
      return handlers.testsRunAffected ? handlers.testsRunAffected(opts) : { ok: false, summary: "tests.runAffected handler not attached" }
    }
    case "preview.snapshot":
      return handlers.previewSnapshot ? handlers.previewSnapshot() : { consoleErrorCount: 0, networkErrorCount: 0 }
    case "buffers.proposePatch": {
      const path = requireString(params[0], "path", 1024)
      assertNotSensitivePath(path)
      await policy.resolveForWrite(path)
      const content = requireString(params[1], "content", 256 * 1024)
      const rationale = requireString(params[2], "rationale", 1024)
      const proposalIndex = proposals.length
      proposals.push(Object.freeze({ kind: "patch", path, content, rationale, requiresApproval: true }))
      return { queued: true, proposalIndex }
    }
    case "worktree.proposeCommand": {
      const program = requireString(params[0], "program", 256)
      if (/\s/.test(program) || program.startsWith("-")) throw new TypeError("program must be a single executable token")
      if (!Array.isArray(params[1]) || params[1].length > 64 || params[1].some((arg) => typeof arg !== "string" || arg.length > 4096)) {
        throw new TypeError("args must be an array of strings")
      }
      const rationale = requireString(params[2], "rationale", 1024)
      const proposalIndex = proposals.length
      proposals.push(
        Object.freeze({
          kind: "command",
          program,
          args: Object.freeze([...params[1]] as string[]),
          rationale,
          requiresApproval: true,
        }),
      )
      return { queued: true, proposalIndex }
    }
    case "pith.slice": {
      const artifactId = requireSafeText(params[0], "artifactId", 64)
      if (!/^[0-9a-f]{64}$/.test(artifactId)) {
        throw new TypeError("artifactId must be a 64-character lowercase hex SHA-256 digest")
      }
      const opts = isRecord(params[1])
        ? {
            start: optionalInt(params[1].start, 1, 10_000_000),
            lines: optionalInt(params[1].lines, 1, 400),
            budgetBytes: optionalInt(params[1].budgetBytes, 128, 65_536),
          }
        : undefined
      const text = handlers.pithSlice
        ? await handlers.pithSlice(artifactId, opts)
        : await slicePithArtifact({ artifactId, ...opts })
      return text === null ? null : capReadText(text)
    }
    case "pith.search": {
      const artifactId = requireSafeText(params[0], "artifactId", 64)
      if (!/^[0-9a-f]{64}$/.test(artifactId)) {
        throw new TypeError("artifactId must be a 64-character lowercase hex SHA-256 digest")
      }
      const query = requireSafeText(params[1], "query", 256)
      const opts = isRecord(params[2])
        ? {
            max: optionalInt(params[2].max, 1, 100),
            budgetBytes: optionalInt(params[2].budgetBytes, 128, 65_536),
          }
        : undefined
      const text = handlers.pithSearch
        ? await handlers.pithSearch(artifactId, query, opts)
        : await searchPithArtifact({ artifactId, query, ...opts })
      return text === null ? null : capReadText(text)
    }
    default:
      throw new Error(`CODEMODE_UNKNOWN_RPC: ${method}`)
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

function requireString(value: unknown, field: string, maxLen: number): string {
  if (typeof value !== "string" || value.length === 0 || value.length > maxLen) {
    throw new TypeError(`invalid ${field}`)
  }
  return value
}

function optionalString(value: unknown, maxLen: number): string | undefined {
  if (value === undefined) return undefined
  return requireString(value, "option", maxLen)
}

function requireInt(value: unknown, min: number, max: number, field: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max) {
    throw new RangeError(`${field} must be between ${min} and ${max}`)
  }
  return value
}

function optionalInt(value: unknown, min: number, max: number): number | undefined {
  if (value === undefined) return undefined
  return requireInt(value, min, max, "option")
}

function requireLspDirection(value: unknown): "incoming" | "outgoing" | "both" {
  if (value === "incoming" || value === "outgoing" || value === "both") {
    return value
  }
  throw new TypeError("direction must be 'incoming', 'outgoing', or 'both'")
}

function requireImpactDirection(value: unknown): "callers" | "callees" | "both" {
  if (value === "callers" || value === "callees" || value === "both") {
    return value
  }
  throw new TypeError("direction must be 'callers', 'callees', or 'both'")
}

function requireRefsAccess(value: unknown): "all" | "write" | "read" | "decl" {
  if (value === "all" || value === "write" || value === "read" || value === "decl") {
    return value
  }
  throw new TypeError("access must be 'all', 'write', 'read', or 'decl'")
}

function requireEditOpKind(value: unknown): CodeModeFcgEditOpKind {
  if (value === "replace" || value === "insert-before" || value === "insert-after" || value === "delete") {
    return value
  }
  throw new TypeError("op must be 'replace', 'insert-before', 'insert-after', or 'delete'")
}

const MAX_EDIT_BATCH_OPS = 32
const MAX_EDIT_BATCH_BYTES = 256 * 1024
const MAX_SDK_READ_CHARS = 24 * 1024
const SAFE_ENV_TEMPLATE_RE = /(?:^|\/)\.env\.(?:example|sample|template|dist)$/i
const SENSITIVE_PATH_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)\.env(?:\.[^/]+)?$/i,
  /(?:^|\/)\.ssh(?:\/|$)/i,
  /\.(?:pem|key|p8|p12|pfx|jwk|kdbx|jks|keystore)$/i,
  /(?:^|\/)(?:id_rsa|id_ed25519|id_ecdsa|id_dsa)(?:\.pub)?$/i,
  /(?:^|\/)\.(?:npmrc|netrc|pypirc|aws\/credentials|docker\/config\.json)$/i,
  /(?:^|\/)(?:credentials|secrets?|service[-_]?account[^/]*)\.(?:json|ya?ml|toml|txt|ini)$/i,
  /(?:^|\/)vault\.json$/i,
]

function requireSafeText(value: unknown, field: string, maxLen: number): string {
  const text = requireString(value, field, maxLen)
  if (/[\x00-\x1f\x7f]/.test(text)) {
    throw new TypeError(`invalid ${field}: control characters are not allowed`)
  }
  return text
}

function optionalSafeOption(value: unknown, field: string, maxLen: number): string | undefined {
  if (value === undefined) return undefined
  const text = requireSafeText(value, field, maxLen).trim()
  if (text.length === 0 || text.startsWith("-")) {
    throw new TypeError(`invalid ${field}`)
  }
  return text
}

async function assertConfinedReadPath(policy: WorkspacePolicy, path: string): Promise<void> {
  assertNotSensitivePath(path)
  if (typeof policy?.resolveExisting === "function") {
    const resolved = await policy.resolveExisting(path)
    assertNotSensitivePath(resolved)
    if (typeof policy.root === "string" && policy.root.length > 0) {
      assertNotSensitivePath(relative(policy.root, resolved))
    }
  }
}

function assertNotSensitivePath(path: string): void {
  const normalized = path.replace(/\\/g, "/").trim()
  if (SAFE_ENV_TEMPLATE_RE.test(normalized)) return
  if (SENSITIVE_PATH_PATTERNS.some((pattern) => pattern.test(normalized))) {
    throw new Error(`CODEMODE_SENSITIVE_PATH: access to ${normalized} is blocked`)
  }
}

function capReadText(text: string): string {
  if (text.length <= MAX_SDK_READ_CHARS) return text
  return text.slice(0, MAX_SDK_READ_CHARS)
}
