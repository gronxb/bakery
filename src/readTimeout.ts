export async function readTimeout<T>(request: Promise<T>): Promise<T> {
  let timer: ReturnType<typeof setTimeout>
  try {
    return await Promise.race([
      request,
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(Error('Sync timed out. Refresh to try again.')), 60000)
      }),
    ])
  } finally {
    clearTimeout(timer)
  }
}
