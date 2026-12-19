import type { Config } from '../config/types.js'

import { formatAdminURL } from '../utilities/formatAdminURL.js'

/**
 * Generates a file path or URL based on the provided parameters.
 *
 * If urlOrPath is an external URL, it returns it as is.
 * If a filename is provided, it constructs a URL using the collection slug and API route.
 * If neither condition is met, it returns null.
 *
 * If you set relative to true, the returned URL will be relative to the serverURL (unless external).
 */
export function generateFilePathOrURL({
  collectionSlug,
  config,
  filename,
  relative,
  serverURL,
  urlOrPath,
}: {
  collectionSlug: string
  config: Pick<Config, 'routes' | 'serverURL'>
  filename?: string
  relative: boolean
  serverURL?: string
  urlOrPath: string | undefined
}): null | string {
  if (urlOrPath) {
    if (!urlOrPath.startsWith('/') && (!serverURL || !urlOrPath.startsWith(serverURL))) {
      // external url
      return urlOrPath
    }
  }

  if (filename) {
    // local file url
    const encodedFilename = encodeURIComponent(filename)
    // `new URL` resolves a `.` / `..` path segment: no template for those
    const template =
      encodedFilename !== '.' && encodedFilename !== '..'
        ? fileURLTemplate(config, collectionSlug, relative)
        : null
    if (template) {
      return template[0] + encodedFilename + template[1]
    }
    return formatAdminURL({
      apiRoute: config.routes?.api || '',
      path: `/${collectionSlug}/file/${encodedFilename}`,
      relative,
      serverURL: config.serverURL,
    })
  }

  return null
}

type FileURLTemplates = {
  absolute: Map<string, [string, string] | null>
  api: string | undefined
  basePath: string | undefined
  relative: Map<string, [string, string] | null>
  routes: Config['routes']
  serverURL: string | undefined
  trailingSlash: string | undefined
}

/** Per `config`: the text around the encoded filename, per `relative` and collection slug. */
const fileURLTemplates = new WeakMap<object, FileURLTemplates>()

const sentinel = 'payloadFileURLSentinel'

/**
 * The text `formatAdminURL` puts around the encoded filename of a collection's file URL, probed
 * with a sentinel filename and checked with the characters `encodeURIComponent` leaves as they are,
 * or `null` (no such template, or `formatAdminURL` throws). Probed again when what
 * `formatAdminURL` reads changes: `NEXT_BASE_PATH`, `NEXT_TRAILING_SLASH`, `config.serverURL`,
 * `config.routes` and its `api`.
 */
const fileURLTemplate = (
  config: Pick<Config, 'routes' | 'serverURL'>,
  collectionSlug: string,
  relative: boolean,
) => {
  const basePath = process.env.NEXT_BASE_PATH
  const trailingSlash = process.env.NEXT_TRAILING_SLASH
  const routes = config.routes
  const api = routes?.api
  const serverURL = config.serverURL
  let templates = fileURLTemplates.get(config)
  if (
    !templates ||
    templates.basePath !== basePath ||
    templates.trailingSlash !== trailingSlash ||
    templates.routes !== routes ||
    templates.api !== api ||
    templates.serverURL !== serverURL
  ) {
    templates = {
      absolute: new Map(),
      api,
      basePath,
      relative: new Map(),
      routes,
      serverURL,
      trailingSlash,
    }
    fileURLTemplates.set(config, templates)
  }
  const bySlug = relative ? templates.relative : templates.absolute
  let template = bySlug.get(collectionSlug)
  if (template === undefined) {
    const format = (encodedFilename: string) =>
      formatAdminURL({
        apiRoute: api || '',
        path: `/${collectionSlug}/file/${encodedFilename}`,
        relative,
        serverURL,
      })
    template = null
    try {
      const parts = format(sentinel).split(sentinel)
      const check = encodeURIComponent("-_.!~*'() %")
      if (parts.length === 2 && format(check) === parts[0] + check + parts[1]) {
        template = [parts[0]!, parts[1]!]
      }
    } catch {
      // formatAdminURL throws for these values: it runs (and throws) per call
    }
    bySlug.set(collectionSlug, template)
  }
  return template
}
