/**
 * Runtime compatibility shims for Dopame OS (libacde).
 * Idempotent with the inline boot script in client/index.html.
 */
declare global {
  interface Window {
    __acdeShimsInstalled?: boolean;
  }
}

export function installAcdeShims(): void {
  if (typeof window === 'undefined' || window.__acdeShimsInstalled) {
    return;
  }
  window.__acdeShimsInstalled = true;

  // 1. Receiver-checked Node.prototype + subclass nodeType / nodeName shim
  // Fixes both DOMPurify (Node.prototype.nodeType returning 0) and Ariakit
  // (Document.prototype.nodeType unconditionally returning 9 when .call()ed on an Element).
  try {
    const KINDS: Array<[Function, number, string | null]> = [
      [Element, 1, null],
      [Text, 3, '#text'],
      [Comment, 8, '#comment'],
      [Document, 9, '#document'],
      [DocumentFragment, 11, '#document-fragment'],
    ];
    if (typeof DocumentType !== 'undefined') KINDS.push([DocumentType, 10, null]);
    if (typeof ProcessingInstruction !== 'undefined') KINDS.push([ProcessingInstruction, 7, null]);
    const elementName = Object.getOwnPropertyDescriptor(Element.prototype, 'nodeName')?.get;
    const subProtos = [
      Document.prototype,
      typeof HTMLDocument !== 'undefined' ? HTMLDocument.prototype : null,
      Object.getPrototypeOf(document),
      Element.prototype,
      Text.prototype,
      Comment.prototype,
      DocumentFragment.prototype,
    ].filter((p, idx, arr): p is object => Boolean(p && p !== Node.prototype && arr.indexOf(p) === idx));

    const patch = (
      prop: 'nodeType' | 'nodeName',
      fallback: (node: Node, kind: [Function, number, string | null]) => number | string | null,
    ) => {
      const desc = Object.getOwnPropertyDescriptor(Node.prototype, prop);
      if (!desc?.get) {
        return;
      }
      const orig = desc.get;
      const unifiedGetter = function (this: unknown) {
        if (!(this instanceof Node)) {
          throw new TypeError('Illegal invocation');
        }
        for (const kind of KINDS) {
          if (this instanceof kind[0]) {
            return fallback(this, kind);
          }
        }
        return orig.call(this);
      };
      Object.defineProperty(Node.prototype, prop, {
        ...desc,
        get: unifiedGetter,
      });
      for (const proto of subProtos) {
        const subDesc = Object.getOwnPropertyDescriptor(proto, prop);
        if (subDesc?.configurable) {
          Object.defineProperty(proto, prop, {
            configurable: true,
            enumerable: subDesc.enumerable,
            get: unifiedGetter,
          });
        }
      }
    };
    patch('nodeType', (_n, k) => k[1]);
    patch('nodeName', (n, k) =>
      k[0] === Element
        ? elementName
          ? elementName.call(n)
          : (n as Element).tagName || ''
        : k[2],
    );
  } catch {
    // Never block app boot
  }

  // 2. Default withCredentials=true for same-origin XMLHttpRequest in libacde
  // so HttpOnly session/refresh cookies are stored and sent on http://acde.local
  try {
    if (typeof XMLHttpRequest !== 'undefined' && typeof XMLHttpRequest.prototype.open === 'function') {
      const origOpen = XMLHttpRequest.prototype.open;
      XMLHttpRequest.prototype.open = function (
        this: XMLHttpRequest,
        method: string,
        url: string | URL,
        ...rest: unknown[]
      ) {
        const ret = origOpen.apply(this, [method, url, ...(rest as [])] as Parameters<typeof origOpen>);
        try {
          const u = typeof url === 'string' ? url : String(url || '');
          if (
            (u.startsWith('/') && !u.startsWith('//')) ||
            (typeof window !== 'undefined' && u.startsWith(window.location.origin))
          ) {
            this.withCredentials = true;
          }
        } catch {
          // Ignore
        }
        return ret;
      } as typeof XMLHttpRequest.prototype.open;
    }
  } catch {
    // Ignore
  }

  // 3. Guard Performance.prototype.measure against missing marks in libacde
  try {
    if (typeof Performance !== 'undefined' && typeof Performance.prototype.measure === 'function') {
      const origMeasure = Performance.prototype.measure;
      Performance.prototype.measure = function (...args: Parameters<Performance['measure']>) {
        try {
          return origMeasure.apply(this, args);
        } catch {
          return undefined as unknown as PerformanceMeasure;
        }
      };
    }
  } catch {
    // Ignore
  }
}

installAcdeShims();
