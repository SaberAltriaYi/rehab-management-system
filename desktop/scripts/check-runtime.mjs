#!/usr/bin/env node
// Copyright (c) 2026 杨玺龙

import { resolve } from 'node:path'
import { validateRuntime } from './runtime-tools.mjs'
import { preflightFromManifest } from './candidate-component-preflight.mjs'

if (process.argv[2] === '--candidate-components') {
  try {
    const args = process.argv.slice(3)
    const receiptIndex = args.indexOf('--receipt')
    let receiptPath
    if (receiptIndex !== -1) {
      if (receiptIndex < 2 || receiptIndex > 3 || args.length !== receiptIndex + 2 ||
          !args[receiptIndex + 1] || args[receiptIndex + 1].startsWith('--'))
        throw Error('用法：--candidate-components <预选清单> <待打包目录> [Owner源码目录] [--receipt <独立选定收据>]')
      receiptPath = args.pop()
      args.pop()
    }
    if (args.length < 2 || args.length > 3 || args.some(arg => arg.startsWith('--')))
      throw Error('候选组件预检参数无效')
    const result = preflightFromManifest(args[0], args[1], args[2], receiptPath)
    process.stdout.write(JSON.stringify(result, null, 2) + '\n')
    process.exitCode = result.exitCode
  } catch (error) {
    process.stdout.write(JSON.stringify({ fullPackageReady:false, releaseAllowed:false, error:error.message, exitCode:1 }) + '\n')
    process.exitCode = 1
  }
} else {
  const root = resolve(process.argv[2] || 'desktop/runtime/1.0.0')
  validateRuntime(root)
  process.stdout.write(`运行资源完整性检查通过：${root}\n`)
}
