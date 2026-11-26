const fs = require('fs'),
	path = require('path'),
	stringSimilarity = require('string-similarity'),
	GREETS_PATH = path.join(__dirname, 'greets.txt')

const GREET_SKILL_ID = 60401301

const ENTITY_MAP = {
	'&': '&amp;',
	'<': '&lt;',
	'>': '&gt;',
	'"': '&quot;',
	"'": '&#39;',
	'/': '&#x2F;',
	'`': '&#x60;',
	'=': '&#x3D;'
}

function escapeHtml(string) {
	return String(string).replace(/[&<>"'`=\/]/g, s => ENTITY_MAP[s])
}

function pick(arr) {
	return arr[Math.floor(Math.random() * arr.length)]
}

let greets = []

function load() {
	try {
		const parsed = []
		const lines = fs.readFileSync(GREETS_PATH, 'utf8').split(/[\r\n]+/g)
		for (const line of lines) {
			const sections = line.split('@')
			if (sections.length < 2) continue
			parsed.push({
				alias: sections[0].replace(/\s/g, '').split('¤'),
				greet: sections[1].split('¤')
			})
		}
		greets = parsed
		console.log('greets.txt loaded')
	} catch (e) {
		console.log('greets.txt loading error')
		console.log(e)
	}
}
load()

module.exports = function Greeter(mod) {
	const command = mod.command || mod.require.command
	const config = require('./config.json')
	const apis = require('./apis.json')
	let translations = {}
	try { translations = require('./translations.json') } catch (e) { translations = {} }

	let players = {}
	let nameToId = {}
	let selfLoc = null
	let selfAngle = 0
	let myGameId = null
	let greetMessage = {}
	let greetName = ''
	let errorCount = 0
	const greetBackCooldowns = new Map()

	function nameDrop(text) {
		return String(text).replace(/\{name\}/gi, greetName || 'friend')
	}

	function logGreet(raw) {
		if (!raw) return
		const fr = translations[raw]
		const who = greetName || '?'
		mod.log(`greet -> ${who}: "${nameDrop(raw)}" | FR: ${fr ? nameDrop(fr) : '(traduction manquante)'}`)
	}

	function dist2(a, b) {
		if (!a || !b) return Infinity
		const dx = a.x - b.x, dy = a.y - b.y, dz = a.z - b.z
		return dx * dx + dy * dy + dz * dz
	}

	const watcher = fs.watch(GREETS_PATH, event => {
		if (event === 'change') load()
	})

	function resetWorld() {
		players = {}
		nameToId = {}
		greetBackCooldowns.clear()
	}

	mod.game.on('leave_game', resetWorld)
	mod.game.on('enter_loading_screen', resetWorld)

	const selfLocHooks = [
		['C_NOTIFY_LOCATION_IN_ACTION', 4],
		['C_NOTIFY_LOCATION_IN_DASH', 4],
		['C_PRESS_SKILL', 4],
		['C_START_SKILL', 7],
		['C_START_TARGETED_SKILL', 7],
		['C_START_COMBO_INSTANT_SKILL', 6],
		['C_START_INSTANCE_SKILL_EX', 5],
		['C_PLAYER_FLYING_LOCATION', 4]
	]
	for (const [name, version] of selfLocHooks) {
		mod.hook(name, version, { filter: { fake: null, modified: null } }, packet => {
			selfLoc = packet.loc
		})
	}

	mod.hook('C_PLAYER_LOCATION', 5, packet => {
		selfLoc = packet.loc
		selfAngle = packet.w
	})

	mod.hook('S_SPAWN_ME', 3, packet => {
		selfLoc = packet.loc
		myGameId = packet.gameId
		resetWorld()
	})

	mod.hook('S_USER_LOCATION', 5, packet => {
		const p = players[packet.gameId]
		if (p) p.loc = packet.loc
	})

	mod.hook('S_SPAWN_USER', 17, event => {
		players[event.gameId] = { name: event.name, loc: event.loc }
		nameToId[event.name] = event.gameId
	})

	mod.hook('S_DESPAWN_USER', 3, event => {
		const p = players[event.gameId]
		if (p) {
			delete nameToId[p.name]
			delete players[event.gameId]
		}
	})

	function getGreet(id) {
		let name
		const p = players[id]
		if (p) name = p.name
		let fallback = ''
		for (const entry of greets) {
			if (entry.alias[0] === '$DEFAULT') fallback = pick(entry.greet)
			if (name !== undefined && entry.alias.includes(name)) return pick(entry.greet)
		}
		greetMessage.default = true
		return config.useDefault ? fallback : ''
	}

	function getRandomApi() {
		const enabled = Object.keys(apis).filter(x => config.apis[x])
		if (!enabled.length) return null
		const chosen = pick(enabled)
		command.message(`Random greeting: ${chosen}`)
		return apis[chosen]
	}

	function getRandomGreeting(cb) {
		const api = getRandomApi()
		if (!api) return cb('')
		let request
		try {
			request = require('node-fetch')
		} catch (e) {
			mod.log('node-fetch unavailable, cannot fetch random greeting')
			return cb('')
		}
		let url = pick(api.url)
		if (api.urlReplaceRandom) {
			url = url.replace(api.urlReplaceRandom, Math.floor(Math.random() * (10 ** api.urlReplaceDigits)))
		}
		request(url, {
			method: 'GET',
			encoding: 'UTF-8',
			json: true,
			headers: { Accept: 'application/json' }
		}).then(res => res.json()).then(result => {
			let msg = result
			if (api.returnObjName) {
				for (const key of api.returnObjName) {
					msg = key === '@RANDOM' ? pick(msg) : msg[key]
				}
			}
			if (api.nameReplace && String(msg).indexOf(api.nameReplace) !== -1) {
				msg = msg.replace(api.nameReplace, greetName)
			}
			cb(msg)
		}).catch(() => {
			errorCount++
			if (errorCount >= 3) {
				mod.log('too many errors getting random greeting, aborting')
				return cb('')
			}
			getRandomGreeting(cb)
		})
	}

	function sendGreetSkill(id) {
		mod.send('C_START_INSTANCE_SKILL', 7, {
			skill: { reserved: 0, npc: false, type: 1, huntingZoneId: 0, id: GREET_SKILL_ID },
			loc: selfLoc,
			w: selfAngle,
			continue: false,
			targets: [{ arrowId: 0, gameId: id, hitCylinderId: 0 }],
			endpoints: [players[id] ? players[id].loc : selfLoc]
		})
	}

	command.add('greet', (...args) => {
		const sub = args[0] ? String(args[0]).toLowerCase() : ''
		if (sub === 'save') {
			fs.writeFile(path.join(__dirname, 'greets.json'), JSON.stringify(greets, null, '\t'), () => {})
			command.message('Greets saved to greets.json')
			return
		}
		if (sub === 'test') {
			errorCount = 0
			getRandomGreeting(msg => command.message(msg))
			return
		}
		const person = args.filter(a => typeof a === 'string').join(' ').trim()
		if (!person) {
			command.message('usage: greet <character name> | greet test | greet save')
			return
		}
		const names = Object.keys(nameToId)
		if (!names.length) {
			command.message('no nearby players to greet')
			return
		}
		const match = stringSimilarity.findBestMatch(person, names).bestMatch
		if (match.rating < 0.4) {
			command.message('person with that name not found - be more specific')
			return
		}
		if (selfLoc === null) {
			command.message('your location is unknown yet, move once and retry')
			return
		}
		sendGreetSkill(nameToId[match.target])
	})

	mod.hook('C_START_INSTANCE_SKILL', 7, event => {
		if (event.skill.id !== GREET_SKILL_ID) return
		const playerKeys = Object.keys(players).map(x => BigInt(x))
		event.targets = event.targets.filter(t => playerKeys.includes(t.gameId))
		const id = event.targets.length > 0 ? event.targets[0].gameId : undefined
		greetName = id !== undefined && players[id] ? players[id].name : ''
		const raw = getGreet(id)
		greetMessage = { text: nameDrop(raw), default: greetMessage.default }
		logGreet(raw)
	})

	mod.hook('S_ACTION_STAGE', '*', { order: 100 }, event => {
		if (!config.autoGreetBack) return
		if (event.skill.id !== GREET_SKILL_ID) return
		const casterId = event.gameId
		if (myGameId !== null && casterId === myGameId) return
		const caster = players[casterId.toString()] || players[casterId]
		if (!caster) return
		const aimedAtMe = event.target !== undefined && event.target !== 0n && myGameId !== null
			? event.target === myGameId
			: dist2(event.loc, selfLoc) <= config.autoGreetBackRange * config.autoGreetBackRange
		if (!aimedAtMe) return
		const key = casterId.toString()
		const now = Date.now()
		const last = greetBackCooldowns.get(key) || 0
		if (now - last < config.autoGreetBackCooldown) return
		greetBackCooldowns.set(key, now)
		const spread = Math.max(0, config.autoGreetBackMaxDelay - config.autoGreetBackMinDelay)
		const delay = config.autoGreetBackMinDelay + Math.floor(Math.random() * (spread + 1))
		mod.setTimeout(() => {
			if (!players[key] || selfLoc === null) return
			sendGreetSkill(casterId)
		}, delay)
	})

	mod.hook('C_CHAT', 1, event => {
		if (event.channel !== 9) return
		if (greetMessage.text && !config.alwaysRandom) {
			if (greetMessage.default && !config.useDefault) return
			event.message = '<FONT>' + escapeHtml(greetMessage.text) + '</FONT>'
			greetMessage = {}
			return true
		} else if (config.defaultRandom || config.alwaysRandom) {
			errorCount = 0
			getRandomGreeting(msg => {
				if (msg) event.message = '<FONT>' + escapeHtml(msg) + '</FONT>'
				mod.send('C_CHAT', 1, event)
			})
			return false
		}
	})

	this.destructor = () => {
		watcher.close()
		command.remove('greet')
	}
}
