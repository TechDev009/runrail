import type { PluginPermission } from "../plugins/manifest.ts"
import { ControlRpcError, isRecord } from "./errors.ts"

export { isRecord }

export function isStringList(value: unknown): value is readonly string[] {
  return Array.isArray(value) && value.length <= 256 && value.every((entry) => typeof entry === "string" && entry.length > 0 && entry.length <= 256)
}

export function requireString(value: unknown, name: string): string {
  if (typeof value !== "string" || value.length === 0 || value.length > 4_096)
    throw new ControlRpcError("CONTROL_INVALID_INPUT", 400, `${name} is invalid`)
  return value
}

export function optionalString(value: unknown): string | undefined {
  return value === undefined ? undefined : requireString(value, "value")
}

export function requireBoundedString(value: unknown, name: string, max: number): string {
  if (typeof value !== "string" || value.length === 0 || value.length > max)
    throw new ControlRpcError("CONTROL_INVALID_INPUT", 400, `${name} is invalid`)
  return value
}

export function requireBoundedSkillId(value: unknown): string {
  const id = requireBoundedString(value, "skill id", 128)
  if (!/^[a-z][a-z0-9._:-]{0,127}$/i.test(id))
    throw new ControlRpcError("CONTROL_INVALID_INPUT", 400, "skill id is invalid")
  return id
}

export function requireNativeId(value: unknown, name: string, max: number): string {
  if (typeof value !== "string" || value.length === 0 || value.length > max || !/^[A-Za-z][A-Za-z0-9._:-]{0,127}$/.test(value))
    throw new ControlRpcError("CONTROL_INVALID_INPUT", 400, `${name} is invalid`)
  return value
}

export function requireNativeText(value: unknown, name: string, max: number): string {
  if (typeof value !== "string" || value.length === 0 || value.length > max || value.includes("\0") || /[\r\n]/.test(value))
    throw new ControlRpcError("CONTROL_INVALID_INPUT", 400, `${name} is invalid`)
  return value
}

export function optionalNativeText(value: unknown, name: string, max: number): string | undefined {
  return value === undefined ? undefined : requireNativeText(value, name, max)
}

export function parseRequiredTimestamp(value: unknown, name: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0 || value > 9_999_999_999_999)
    throw new ControlRpcError("CONTROL_INVALID_INPUT", 400, `${name} is invalid`)
  return value
}

export function parseToken(value: unknown, name: string, max: number): string {
  if (typeof value !== "string" || value.length === 0 || value.length > max || !/^[A-Za-z][A-Za-z0-9._:-]{0,127}$/.test(value))
    throw new ControlRpcError("CONTROL_INVALID_INPUT", 400, `${name} is invalid`)
  return value
}

export function requireBoolean(value: unknown, name: string): boolean {
  if (typeof value !== "boolean") throw new ControlRpcError("CONTROL_INVALID_INPUT", 400, `${name} is invalid`)
  return value
}

export function optionalBoolean(value: unknown): boolean | undefined {
  return value === undefined ? undefined : requireBoolean(value, "boolean")
}

export function parseOptionalBound(value: unknown, min: number, max: number, name: string): number | undefined {
  if (value === undefined) return undefined
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < min || value > max)
    throw new ControlRpcError("CONTROL_INVALID_INPUT", 400, `${name} is invalid`)
  return value
}

export function parseRequiredBound(value: unknown, min: number, max: number, name: string): number {
  const parsed = parseOptionalBound(value, min, max, name)
  if (parsed === undefined) throw new ControlRpcError("CONTROL_INVALID_INPUT", 400, `${name} is required`)
  return parsed
}

export function parseQueryBound(value: string | null, min: number, max: number, name: string): number | undefined {
  if (value === null) return undefined
  if (!/^-?\d{1,10}$/.test(value)) throw new ControlRpcError("CONTROL_INVALID_INPUT", 400, `${name} is invalid`)
  const parsed = Number.parseInt(value, 10)
  return parseOptionalBound(parsed, min, max, name)
}

export function parseScalarEnum<T extends string>(value: unknown, allowed: readonly T[], name: string): T | undefined {
  if (value === undefined) return undefined
  const match = allowed.find((candidate) => candidate === value)
  if (match === undefined) throw new ControlRpcError("CONTROL_INVALID_INPUT", 400, `${name} is invalid`)
  return match
}

export function parseEnumList<T extends string>(value: unknown, allowed: readonly T[], name: string): readonly T[] | undefined {
  if (value === undefined) return undefined
  if (!Array.isArray(value) || value.length > 16) throw new ControlRpcError("CONTROL_INVALID_INPUT", 400, `${name} is invalid`)
  const result: T[] = []
  for (const item of value) {
    const match = allowed.find((candidate) => candidate === item)
    if (match === undefined || result.includes(match)) throw new ControlRpcError("CONTROL_INVALID_INPUT", 400, `${name} is invalid`)
    result.push(match)
  }
  return Object.freeze(result)
}

export function parseStringList(value: unknown, name: string): readonly string[] {
  if (value === undefined) return Object.freeze([])
  if (!Array.isArray(value) || value.length > 64 || value.some((item) => typeof item !== "string" || item.length === 0 || item.length > 128))
    throw new ControlRpcError("CONTROL_INVALID_INPUT", 400, `${name} is invalid`)
  return Object.freeze([...new Set(value)])
}

export function parsePermissions(value: unknown): readonly PluginPermission[] {
  const permissions = parseStringList(value, "permissions")
  return Object.freeze(permissions.map(parsePluginPermission))
}

export function parsePluginPermission(value: string): PluginPermission {
  if (value === "filesystem.read" || value === "filesystem.write" || value === "process.exec" || value === "network.request" || value === "credentials.read")
    return value
  throw new ControlRpcError("CONTROL_INVALID_INPUT", 400, "permissions are invalid")
}
