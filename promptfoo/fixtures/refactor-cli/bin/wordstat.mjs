#!/usr/bin/env node
import fs from 'node:fs'

const filePath = process.argv[2]
if (!filePath) {
  console.error('Usage: node bin/wordstat.mjs <file>')
  process.exit(1)
}

const content = fs.readFileSync(filePath, 'utf8')
const lines = content === '' ? 0 : content.replace(/\n$/, '').split('\n').length
const words = content.trim() === '' ? 0 : content.trim().split(/\s+/).length
const bytes = Buffer.byteLength(content, 'utf8')
console.log(`${lines} ${words} ${bytes}`)
