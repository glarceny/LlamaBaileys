import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

// guards against the regression where keys.set was called with a string type
// name instead of an object: the auth layer then throws
// "Cannot use 'in' operator to search for 'pre-key' in sender-key-memory"
const root = fileURLToPath(new URL('../lib/', import.meta.url))
const files = []
const walk = dir => {
	for (const entry of readdirSync(dir)) {
		const path = join(dir, entry)
		if (statSync(path).isDirectory()) {
			walk(path)
		} else if (path.endsWith('.js') && !path.endsWith('.d.js')) {
			files.push(path)
		}
	}
}
walk(root)

const bad = []
for (const file of files) {
	const source = readFileSync(file, 'utf8')
	const call = /keys\.set\(\s*(['"`])/g
	let match
	while ((match = call.exec(source))) {
		const line = source.slice(0, match.index).split('\n').length
		bad.push(`${file.slice(root.length)}:${line}`)
	}
}

console.log('checked files:', files.length, '| bad keys.set calls:', bad.length ? bad.join(', ') : 'none')
if (bad.length) {
	throw new Error('keys.set must be called with an object as its first argument')
}
