import { createNullObject } from '../utils'

export const LABEL_REG_EXP_STR = '[^/]+'
// Match line terminators without changing the flags of user-defined parameter patterns.
export const ONLY_WILDCARD_REG_EXP_STR = '[^]*'
export const PREFIXED_WILDCARD_REG_EXP_STR = '[^/]*'
export const TAIL_WILDCARD_REG_EXP_STR = '(?:|/[^]*)'
export const PATH_ERROR = Symbol()

export type ParamAssocArray = [string, number][]
export interface Context {
  varIndex: number
}

const regExpMetaChars = new Set('.\\+*[^]$()')

function canMatchSlash(regexpStr: string): boolean {
  if (regexpStr === LABEL_REG_EXP_STR || regexpStr === PREFIXED_WILDCARD_REG_EXP_STR) {
    return false
  }
  for (let i = 0; i < regexpStr.length; i++) {
    const ch = regexpStr[i]
    if (ch === '\\') {
      const next = regexpStr[++i]
      if (!next) {
        break
      }
      if (next === 'D' || next === 'W' || next === 'S' || next === '/') {
        return true
      }
      if (
        next === 'p' ||
        next === 'P' ||
        next === 'x' ||
        next === 'u' ||
        (next >= '0' && next <= '7')
      ) {
        let esc = '\\' + next
        if ((next === 'p' || next === 'P' || next === 'u') && regexpStr[i + 1] === '{') {
          const end = regexpStr.indexOf('}', i + 2)
          if (end !== -1) {
            esc += regexpStr.slice(i + 1, end + 1)
            i = end
          }
        } else if (next === 'x') {
          esc += regexpStr.slice(i + 1, i + 3)
          i += 2
        } else if (next === 'u') {
          esc += regexpStr.slice(i + 1, i + 5)
          i += 4
        } else if (next >= '0' && next <= '7') {
          const octal = regexpStr.slice(i + 1, i + 3).match(/^[0-7]{0,2}/)
          if (octal) {
            esc += octal[0]
            i += octal[0].length
          }
        }
        try {
          if (new RegExp(esc, next === 'p' || next === 'P' ? 'u' : '').test('/')) {
            return true
          }
        } catch {
          // ignore invalid escape fragments
        }
      }
      continue
    }
    if (ch === '.' || ch === '/') {
      return true
    }
    if (ch === '[') {
      const start = i
      for (i++; i < regexpStr.length; i++) {
        if (regexpStr[i] === '\\') {
          i++
        } else if (regexpStr[i] === ']') {
          break
        }
      }
      if (new RegExp(regexpStr.slice(start, i + 1)).test('/')) {
        return true
      }
    }
  }
  return false
}

function hasNonWildcardChild(children: Record<string, Node>): boolean {
  for (const k in children) {
    if (k !== ONLY_WILDCARD_REG_EXP_STR && k !== TAIL_WILDCARD_REG_EXP_STR) {
      return true
    }
  }
  return false
}

/**
 * Sort order:
 * 1. literal
 * 2. special pattern (e.g. :label{[0-9]+})
 * 3. common label pattern (e.g. :label)
 * 4. wildcard
 */
function compareKey(a: string, b: string): number {
  if (a.length === 1) {
    return b.length === 1 ? (a < b ? -1 : 1) : -1
  }
  if (b.length === 1) {
    return 1
  }

  // wildcard: the tail wildcard precedes the only wildcard, which matches a superset of it
  if (a === ONLY_WILDCARD_REG_EXP_STR || a === TAIL_WILDCARD_REG_EXP_STR) {
    return b === ONLY_WILDCARD_REG_EXP_STR ? -1 : 1
  } else if (b === ONLY_WILDCARD_REG_EXP_STR || b === TAIL_WILDCARD_REG_EXP_STR) {
    return -1
  }

  // label
  if (a === LABEL_REG_EXP_STR) {
    return 1
  } else if (b === LABEL_REG_EXP_STR) {
    return -1
  }

  return a.length === b.length ? (a < b ? -1 : 1) : b.length - a.length
}

export class Node {
  // handler index of a dynamic path, or -1 for a static path terminal
  #index?: number
  #varIndex?: number
  #canMatchSlash?: boolean
  #children: Record<string, Node> = createNullObject()

  #assertSlashChildAllowed(childKey: string): void {
    if (!this.#canMatchSlash) {
      return
    }
    if (childKey === ONLY_WILDCARD_REG_EXP_STR || childKey === TAIL_WILDCARD_REG_EXP_STR) {
      if (hasNonWildcardChild(this.#children)) {
        throw PATH_ERROR
      }
    } else if (
      this.#index !== undefined ||
      this.#children[ONLY_WILDCARD_REG_EXP_STR] ||
      this.#children[TAIL_WILDCARD_REG_EXP_STR]
    ) {
      throw PATH_ERROR
    }
  }

  insert(
    tokens: readonly string[],
    index: number,
    paramMap: ParamAssocArray,
    context: Context,
    keys: string[]
  ): void {
    // eslint-disable-next-line @typescript-eslint/no-this-alias
    let node: Node = this
    for (let i = 0, len = tokens.length; i < len; i++) {
      const token = tokens[i]
      const pattern =
        token.length === 1
          ? token === '*'
            ? i === len - 1
              ? ['', '', ONLY_WILDCARD_REG_EXP_STR] // '*' matches to all the trailing paths
              : tokens[i + 1][0] !== '/'
                ? null // only a '*' that ends a segment is a wildcard
                : tokens[i - 1] === '/'
                  ? ['', '', LABEL_REG_EXP_STR] // a standalone '*' takes a whole segment
                  : ['', '', PREFIXED_WILDCARD_REG_EXP_STR] // 'x*' may take nothing
            : null
          : token === '/*'
            ? ['', '', TAIL_WILDCARD_REG_EXP_STR] // '/path/to/*' also matches '/path/to'
            : token.match(/^\:([^\{\}]+)(?:\{(.+)\})?$/)

      let nextNode: Node
      if (pattern) {
        const name = pattern[1]
        let regexpStr = pattern[2] || LABEL_REG_EXP_STR
        if (name && pattern[2]) {
          if (regexpStr.startsWith('^')) {
            throw PATH_ERROR
          }
          if (new RegExp(regexpStr).test('')) {
            // an empty capture is indistinguishable from the handler marker `$()` at match time
            throw PATH_ERROR
          }
          regexpStr = regexpStr.replace(/^\((?!\?)(?=[^)]+\)$)/, '(?:') // (a|b) => (?:a|b)
          if (/\((?!\?:)/.test(regexpStr)) {
            // prefix(?:a|b) is allowed, but prefix(a|b) is not
            throw PATH_ERROR
          }
          if (regexpStr.length === 1 && regExpMetaChars.has(regexpStr)) {
            // a single-char pattern like :x{.} is ambiguous with a literal character
            throw PATH_ERROR
          }
        }

        keys.push(regexpStr)
        nextNode = node.#children[regexpStr]
        if (!nextNode) {
          if (
            regexpStr !== ONLY_WILDCARD_REG_EXP_STR &&
            (regexpStr !== TAIL_WILDCARD_REG_EXP_STR ||
              node.#children[PREFIXED_WILDCARD_REG_EXP_STR])
          ) {
            for (const k in node.#children) {
              if (
                // a single-char pattern coexists with single-char literals as a literal does
                (regexpStr.length > 1 || k.length > 1) &&
                k !== ONLY_WILDCARD_REG_EXP_STR &&
                // a prefixed wildcard only partially overlaps a tail wildcard, so the two
                // cannot be represented together
                (k !== TAIL_WILDCARD_REG_EXP_STR || regexpStr === PREFIXED_WILDCARD_REG_EXP_STR)
              ) {
                throw PATH_ERROR
              }
            }
          }
          node.#assertSlashChildAllowed(regexpStr)
          nextNode = node.#children[regexpStr] = new Node()
          if (
            regexpStr !== ONLY_WILDCARD_REG_EXP_STR &&
            regexpStr !== TAIL_WILDCARD_REG_EXP_STR &&
            canMatchSlash(regexpStr)
          ) {
            nextNode.#canMatchSlash = true
          }
        }
        if (name !== '') {
          nextNode.#varIndex ??= context.varIndex++
          paramMap.push([name, nextNode.#varIndex])
        }
      } else {
        keys.push(token)
        nextNode = node.#children[token]
        if (!nextNode) {
          for (const k in node.#children) {
            if (
              k.length > 1 &&
              k !== ONLY_WILDCARD_REG_EXP_STR &&
              k !== TAIL_WILDCARD_REG_EXP_STR
            ) {
              throw PATH_ERROR
            }
          }
          node.#assertSlashChildAllowed(token)
          nextNode = node.#children[token] = new Node()
        }
      }

      node = nextNode
    }

    if (
      node.#index !== undefined ||
      (node.#canMatchSlash && hasNonWildcardChild(node.#children))
    ) {
      throw PATH_ERROR
    }
    node.#index = index
  }

  buildRegExpStr(): string {
    const childKeys = Object.keys(this.#children).sort(compareKey)

    const strList = childKeys
      .map((k) => {
        const c = this.#children[k]
        const childStr = c.buildRegExpStr()
        // an empty childStr means a static-only branch, which is handled by staticMap
        return childStr === ''
          ? ''
          : (typeof c.#varIndex === 'number'
              ? `(${k})@${c.#varIndex}`
              : regExpMetaChars.has(k)
                ? `\\${k}`
                : k) + childStr
      })
      .filter(Boolean)

    if (typeof this.#index === 'number' && this.#index !== -1) {
      strList.unshift(`#${this.#index}`)
    }

    if (strList.length === 0) {
      return ''
    }
    if (strList.length === 1) {
      return strList[0]
    }

    return '(?:' + strList.join('|') + ')'
  }
}
