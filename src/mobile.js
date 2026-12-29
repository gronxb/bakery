import { NativeModuleRegistry, Platform } from '@bake-native/core'
import { Linking } from '@bake-native/react'
import { readMobile } from './mobileData.mjs'

export const ios = Platform.OS === 'ios'
const storage = () => NativeModuleRegistry.get('BakeryStore')
export const copyText = (text) =>
  ios ? storage().copyText(text) : NativeModuleRegistry.get('Clipboard').writeText(text)
export const openLink = (url) => (ios ? storage().open(url) : Linking.openURL(url))

async function get(path) {
  const res = await fetch('https://api.github.com/' + path, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'Bakery-Preview' },
  })
  if (!res.ok) throw Error('GitHub ' + res.status + ' · Check public access or rate limits')
  return res.json()
}

export async function auth(action) {
  if (!ios) return desktopRequest('auth', { method: action })
  return JSON.parse(await storage().auth(action))
}

export function mobileRequest(path, body, account) {
  const db = storage()
  const read = account ? async (route) => JSON.parse(await db.github(route, account)) : get
  return readMobile(db, account, read, path, body)
}

export async function desktopRequest(path, body) {
  const response = await fetch('http://127.0.0.1:4387/' + path, {
    method: body ? 'POST' : 'GET',
    headers: { 'X-Bakery': 'preview', 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  })
  const data = await response.json()
  if (!response.ok) throw Error(data.error)
  return data
}
