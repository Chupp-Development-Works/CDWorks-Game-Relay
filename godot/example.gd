extends Node
## Smallest possible lobby: attach to an empty scene, fill in SERVER and KEY, run two copies.
## The first presses H to host and reads out the code, the second types the code and presses Enter.

const SERVER := "wss://relay.example.com"
const KEY := "the key from: node games.js add my-game"
const VERSION := "1"

var typed := ""


func _ready() -> void:
	multiplayer.peer_connected.connect(func(id: int) -> void:
		print("player %d is here" % id)
		say.rpc_id(id, "hello from %d" % multiplayer.get_unique_id()))
	multiplayer.peer_disconnected.connect(func(id: int) -> void: print("player %d left" % id))
	print("H to host, or type a join code and press Enter")


func _unhandled_key_input(e: InputEvent) -> void:
	if not e.is_pressed() or multiplayer.multiplayer_peer is RelayPeer:
		return
	if e.keycode == KEY_ENTER:
		start(func(p: RelayPeer) -> Error: return p.join(SERVER, KEY, VERSION, typed))
	elif e.keycode == KEY_H and typed == "":
		start(func(p: RelayPeer) -> Error: return p.host(SERVER, KEY, VERSION, 4))
	elif e.unicode > 32:
		typed += char(e.unicode).to_upper()
		print(typed)


func start(how: Callable) -> void:
	var p := RelayPeer.new()
	p.opened.connect(func(code: String) -> void: print("you're in, the code is ", code))
	p.refused.connect(func(why: String, detail: String) -> void:
		print("no luck: ", why, " ", detail)
		multiplayer.multiplayer_peer = OfflineMultiplayerPeer.new())
	if how.call(p) == OK:
		multiplayer.multiplayer_peer = p


@rpc("any_peer", "reliable")
func say(text: String) -> void:
	print("%d says: %s" % [multiplayer.get_remote_sender_id(), text])
