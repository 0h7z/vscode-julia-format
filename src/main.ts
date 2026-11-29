import { exec, spawn } from "node:child_process"
import { onExit } from "./onexit.ts"
import { promisify } from "node:util"
import { readableToString, streamEnd, streamWrite } from "@rauschma/stringio"
import { structuredPatch } from "diff"
import type { Hunk } from "diff"
import untildify from "untildify"
import vscode from "vscode"

export const promiseExec = promisify(exec)
export let registration: vscode.Disposable | undefined

let installingJlFmt = false
const vscodeOutput = vscode.window.createOutputChannel(`Julia Formatter`)
const progressBar = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, -1)
progressBar.text = `Formatting...`

export async function runJulia(arg: string) {
	const julia = await getJulia()
	const config = vscode.workspace.getConfiguration(`julia-format`)
	const args = config.get(`args`) as string

	const { stdout, stderr } = await promiseExec(`${julia} ${args} --startup-file=no ${arg}`)
	if (stderr.trim()) vscodeOutput.appendLine(`=== begin stderr ===\n${stderr}\n=== end stderr ===`)
	return stdout
}
export async function getJulia(): Promise<string> {
	// https://github.com/julia-vscode/julia-vscode/blob/dd94db5/src/settings.ts#L8-L14
	const section = vscode.workspace.getConfiguration(`julia`)
	let jlpath = section ? untildify(section.get<string>(`executablePath`, `julia`)) : null
	if (jlpath === ``) {
		jlpath = null
	}
	// https://github.com/iansan5653/vscode-format-python-docstrings/blob/0135de8/src/extension.ts#L15-L45
	if (jlpath !== null) {
		try {
			await promiseExec(`${jlpath} --version`)
			return jlpath
		} catch {
			vscode.window.showErrorMessage(`The Julia path set in the \`julia.executablePath\` setting is invalid. Check the value or clear the setting to use the global Julia installation.`)
		}
	}
	try {
		await promiseExec(`julia --version`)
		return `julia`
	} catch (err) {
		try {
			await promiseExec(`jl --version`)
			return `jl`
		} catch {
			vscode.window.showErrorMessage(`Julia is either not installed or not properly configured. Check that the Julia location is set in VSCode or provided in the system environment variables.`)
			throw err
		}
	}
}

// https://github.com/iansan5653/vscode-format-python-docstrings/blob/0135de8/src/extension.ts#L54-L72
export async function buildFormatArgs(path: string): Promise<string[]> {
	const config = vscode.workspace.getConfiguration(`julia-format`)

	const args = config.get(`args`) as string
	const flag = config.get(`flag`) as string
	const inop = config.get(`inop`) as string
	const expr = `
	const parse_error(f, p) =
		p.head == :toplevel && for (i, x) ∈ enumerate(p.args)
			x isa Expr && x.head ∈ (:error, :incomplete) || continue
			l = p.args[i-1]
			@static if VERSION < v"1.10"
				i = replace(join(x.args, ", "), '"' => '\`')
				e = "ParseError:\\xa$l\\xa" .* x.args
			else
				i = x.args[1].detail.diagnostics[1].message
				e = sprint.(showerror, x.args)
			end
			n = l.line
			println.(e .* "\\xa")
			throw(Meta.ParseError("$f:$n: $i"))
		end
	const text, path = read(stdin, String), strip(raw""" ${path} """)
	parse_error(path, Meta.parseall(text, filename = basename(path)))
	print(format_text(text; ${flag}))
	` // main.jl

	const for_in_op = inop.trim().replace(/ {2,}/g, ` `)
	const args_list = [
		...args.split(/(?<!\\) /).filter(Boolean),
		`-e`,
		`using JuliaFormatter` +
		( for_in_op === `` ? `` : `
		@static isdefined(JuliaFormatter, :valid_for_in_op) &&
		(JuliaFormatter.valid_for_in_op(s::String) = s ∈ split(raw""" ${for_in_op} """))
		` )
		+ expr, // prettier-ignore
	]

	vscodeOutput.appendLine(`Running Julia with args: ${JSON.stringify(args_list)}`)

	return args_list
}

// https://github.com/iansan5653/vscode-format-python-docstrings/blob/0135de8/src/extension.ts#L78-L90
export async function installFormatter(): Promise<void> {
	const mod = `JuliaFormatter`
	const arg = `-e "using Pkg; Pkg.Registry.update(); s = string(:${mod}); Pkg.add(s); Pkg.update(s)"`
	try {
		vscodeOutput.appendLine(`Running Julia with: ${arg}`)
		const stdout = await runJulia(arg)
		if (stdout.trim()) vscodeOutput.appendLine(stdout)
	} catch (err) {
		vscode.window.showErrorMessage(`Could not install ${mod} automatically. Please manually install it into proper environment.\n\nFull error: ${err}.`)
		throw err
	}
}

// https://github.com/iansan5653/vscode-format-python-docstrings/blob/0135de8/src/extension.ts#L101-L132
export async function alertFormattingError(error: FormatException): Promise<void> {
	const err = error.message
	vscodeOutput.appendLine(err)

	// https://github.com/JuliaLang/Pkg.jl/blob/master/src/API.jl
	// `$name` is a direct dependency, but does not appear in the manifest.

	// https://github.com/JuliaLang/julia/blob/master/base/loading.jl
	// https://github.com/JuliaLang/julia/pull/52795
	// mod::Symbol, pkg::PkgId
	// Package $(repr(MIME"text/plain"(), pkg)) is required but does not seem to be installed:
	// Package $mod not found in current path$hint_message.$install_message
	// Package $pkg is required but does not seem to be installed:
	const mod = `JuliaFormatter`
	const pkg = `${mod} [98e50ef6-434e-11e9-1051-2b60c6c9e899]`
	if (
		err.startsWith(`ERROR: \`${mod}\` is a direct dependency, but does not appear in the manifest`) ||
		err.startsWith(`ERROR: ArgumentError: Package ${mod} not found in current path`) ||
		err.startsWith(`ERROR: ArgumentError: Package ${pkg} is required but does not seem to be installed`) ||
		err.startsWith(`ERROR: MethodError: no method matching ${mod}.Options(`) //
	) {
		const installButton = `Install Module`
		const response = await vscode.window.showErrorMessage(`The Julia package \`${mod}\` must be installed to format code. Installation will take some time.`, installButton)
		if (response !== installButton) return
		let progress = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, -1)
		try {
			installingJlFmt = true
			progress.text = `Installing ${mod}...`
			progress.show()
			await installFormatter()
		} finally {
			installingJlFmt = false
			progress.dispose()
		}
	} else if (
		err.startsWith(`ERROR: Base.Meta.ParseError`) ||
		err.startsWith(`ERROR: ParseError`) //
	) {
		const button = `Detail`
		const err_header_match = err.match(/(?:^|\n)(ERROR:.*?)\s*Stacktrace:/s)
		const err_body = (err_header_match && err_header_match[1]) || err

		const response = await vscode.window.showErrorMessage(err_body, button)
		if (response === button) vscode.workspace.openTextDocument({ content: error.cause ?? err, language: `plaintext` }).then((doc) => vscode.window.showTextDocument(doc))
	} else {
		const button = `Submit Bug Report`
		const err_header_match = err.match(/^(ERROR:.*)/m)
		const err_body = (err_header_match && err_header_match[1]) || `Unknown Error: Could not format code. Full error:\n\n${err}`

		const response = await vscode.window.showErrorMessage(err_body, button)
		if (response === button) vscode.commands.executeCommand(`vscode.open`, vscode.Uri.parse(`https://github.com/0h7z/vscode-julia-format/issues/new`))
	}
}

// https://github.com/iansan5653/vscode-format-python-docstrings/blob/0135de8/src/extension.ts#L142-L152
export async function format(path: string, content: string): Promise<Hunk[]> {
	const julia = await getJulia()
	const args: string[] = await buildFormatArgs(vscode.workspace.asRelativePath(path).replace(/\\/g, `/`))

	progressBar.show()

	try {
		const tabSize = vscode.workspace.getConfiguration(`julia-format`).get(`tabs`) as number
		const formatter = spawn(julia, args)
		const tabToSpace = (s: string): string => {
			const r = RegExp(`^(\t*)\t(?!⋮$)`, `mg`)
			while (r.test(s)) s = s.replace(r, `$1${" ".repeat(tabSize)}`)
			return s
		}
		const spaceToTab = (s: string): string => {
			const r = RegExp(`^(\t*)${" ".repeat(tabSize)}(?!⋮$)`, `mg`)
			while (r.test(s)) s = s.replace(r, `$1\t`)
			return s
		}

		await streamWrite(formatter.stdin, tabToSpace(content))
		await streamEnd(formatter.stdin)

		const formatted = await readableToString(formatter.stdout)
		const result = tabSize >= 1 ? spaceToTab(formatted) : formatted

		try {
			await onExit(formatter, vscodeOutput)
		} catch (s) {
			throw new Error(`${s}`, { cause: formatted })
		}

		const patch = structuredPatch(path, path, content, result)
		return patch.hunks
	} catch (e) {
		const err = e as FormatException
		if (!installingJlFmt) alertFormattingError(err)
		throw err
	} finally {
		progressBar.hide()
	}
}

// https://github.com/iansan5653/vscode-format-python-docstrings/blob/0135de8/src/extension.ts#L159-L180
export function hunksToEdits(hunks: Hunk[]): vscode.TextEdit[] {
	return hunks.map((hunk): vscode.TextEdit => {
		const startPos = new vscode.Position(hunk.oldStart - 1, 0)
		const endPos = new vscode.Position(hunk.oldStart - 1 + hunk.oldLines, 0)
		const editRange = new vscode.Range(startPos, endPos)

		const newTextFragments: string[] = []
		hunk.lines.forEach((line) => {
			const firstChar = line.charAt(0)
			// https://github.com/kpdecker/jsdiff/pull/393
			if (firstChar === ` ` || firstChar === `+`) newTextFragments.push(line.substring(1), `\n`)
		})
		const newText = newTextFragments.join(``)

		return vscode.TextEdit.replace(editRange, newText)
	})
}

export async function activate() {
	try {
		const str = `
		using Pkg: Pkg
		println("Julia v$VERSION")
		d = dirname(replace(Base.active_project(), "\\x5c" => "/"))
		endswith("/.julia/environments/vscode-julia-format")(d) && cd(mkpath(d)) do
			f = sort([Base.manifest_names...], by = contains("-v"))[end]
			!ispath(f) && (touch(f); Pkg.add("JuliaFormatter"))
		end
		Pkg.instantiate()
		Pkg.status()
		`.replace(/"/g, `\\"`)
		vscodeOutput.appendLine(await runJulia(`-e "${str}"`))
	} catch (err) {
		if (err) vscodeOutput.appendLine(`${err}`)
	} finally {
		registration = vscode.languages.registerDocumentFormattingEditProvider(`julia`, {
			async provideDocumentFormattingEdits(document: vscode.TextDocument): Promise<vscode.TextEdit[]> {
				const hunks = await format(document.fileName, document.getText())
				return hunksToEdits(hunks)
			},
		})
		vscodeOutput.appendLine(`Initialized Julia Formatter extension`)
		await format(``, ``)
	}
}

export interface FormatException extends Error {
	cause: string
}

// this method is called when your extension is deactivated
export function deactivate() {
	if (registration) {
		registration.dispose()
	}
}
