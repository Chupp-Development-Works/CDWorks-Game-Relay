class_name RelayPeer
extends MultiplayerPeerExtension
## Godot multiplayer over a game-relay server: the host gets a join code, everyone connects outwards, no port forwards.
## Use it like any other peer:
##   var p := RelayPeer.new()
##   p.host("wss://relay.example.com", KEY, "1.0", 4)      # or p.join("wss://relay.example.com", KEY, "1.0", "TRSH-42")
##   p.opened.connect(func(code): ...)                     # you're in; the host shows `code` to friends
##   p.refused.connect(func(why, detail): ...)             # no-room, full, version, bad-key, busy, slow-down, kicked, closed, unreachable
##   multiplayer.multiplayer_peer = p
## Everyone is connected to everyone, so RPCs between two clients don't detour through the host.

signal opened(code: String)
signal refused(why: String, detail: String)

const LATE := 32 * 1024  # with this much still queued, packets that may get lost aren't worth sending
const PATIENCE_MS := 9000

var code := ""

var _ws := WebSocketPeer.new()
var _hello := {}
var _greeted := false
var _status := MultiplayerPeer.CONNECTION_DISCONNECTED
var _id := 0
var _peers := {}
var _inbox: Array = []  # [sender, flags, data]
var _target := 0
var _mode := MultiplayerPeer.TRANSFER_MODE_RELIABLE
var _channel := 0
var _refusing := false
var _last_poll := 0
var _waited := 0
var _why := ""


func host(server: String, key: String, version: String, max_players: int) -> Error:
	_id = 1
	return _open(server, {"op": "host", "key": key, "version": version, "max": max_players})


func join(server: String, key: String, version: String, room_code: String) -> Error:
	return _open(server, {"op": "join", "key": key, "version": version, "code": room_code})


func _open(server: String, hello: Dictionary) -> Error:
	_hello = hello
	_ws.inbound_buffer_size = 1 << 18
	_ws.outbound_buffer_size = 1 << 18
	_ws.max_queued_packets = 4096
	var err := _ws.connect_to_url(server.trim_suffix("/") + "/v1/play")
	if err == OK:
		_status = MultiplayerPeer.CONNECTION_CONNECTING
		_last_poll = Time.get_ticks_msec()
		_waited = 0
	return err


func _poll() -> void:
	if _status == MultiplayerPeer.CONNECTION_DISCONNECTED:
		return
	_waited += mini(Time.get_ticks_msec() - _last_poll, 250)  # a stalled frame isn't the server's fault
	_last_poll = Time.get_ticks_msec()
	_ws.poll()
	var state := _ws.get_ready_state()
	if state == WebSocketPeer.STATE_OPEN and not _greeted:
		_greeted = true
		_ws.set_no_delay(true)
		_ws.send_text(JSON.stringify(_hello))
	while _ws.get_available_packet_count() > 0:
		var data := _ws.get_packet()
		if _ws.was_string_packet():
			var said: Variant = JSON.parse_string(data.get_string_from_utf8())
			if said is Dictionary:
				_control(said)
		elif data.size() >= 5:
			_inbox.append([data.decode_s32(0), data[4], data.slice(5)])
	if _status == MultiplayerPeer.CONNECTION_CONNECTING and _waited > PATIENCE_MS:
		_shut("unreachable")
	elif state == WebSocketPeer.STATE_CLOSED:
		_shut("unreachable" if _status == MultiplayerPeer.CONNECTION_CONNECTING else "closed")


func _control(m: Dictionary) -> void:
	match m.get("op"):
		"hosted", "joined":
			_id = int(m.id)
			code = m.code
			_status = MultiplayerPeer.CONNECTION_CONNECTED
			opened.emit(code)
			for p: Variant in m.get("peers", []):
				_peers[int(p)] = true
				peer_connected.emit(int(p))
		"peer":
			_peers[int(m.id)] = true
			peer_connected.emit(int(m.id))
		"left":
			_peers.erase(int(m.id))
			peer_disconnected.emit(int(m.id))
		"closed":
			_shut("closed")
		"error":
			_shut(m.get("why", "closed"), str(m.get("theirs", "")))


func _shut(why: String, detail := "") -> void:
	if _status == MultiplayerPeer.CONNECTION_DISCONNECTED:
		return
	_status = MultiplayerPeer.CONNECTION_DISCONNECTED
	_ws.close()
	_inbox.clear()
	_peers.clear()
	refused.emit(why, detail)


## Host only: stop new people from joining, or let them in again.
func lock(on: bool) -> void:
	if _status == MultiplayerPeer.CONNECTION_CONNECTED and _id == 1:
		_ws.send_text(JSON.stringify({"op": "lock", "on": on}))


# --- what MultiplayerPeer wants -------------------------------------------------------
func _put_packet_script(data: PackedByteArray) -> Error:
	if _status != MultiplayerPeer.CONNECTION_CONNECTED:
		return ERR_UNCONFIGURED
	var may_drop := _mode != MultiplayerPeer.TRANSFER_MODE_RELIABLE
	if may_drop and _ws.get_current_outbound_buffered_amount() > LATE:
		return OK
	var out := PackedByteArray()
	out.resize(5)
	out.encode_s32(0, _target)
	out[4] = int(may_drop) | (_mode << 1) | (mini(_channel, 31) << 3)
	out.append_array(data)
	return _ws.send(out)


func _get_packet_script() -> PackedByteArray:
	return _inbox.pop_front()[2] if not _inbox.is_empty() else PackedByteArray()


func _get_available_packet_count() -> int:
	return _inbox.size()


func _get_packet_peer() -> int:
	return _inbox[0][0] if not _inbox.is_empty() else 0


func _get_packet_mode() -> MultiplayerPeer.TransferMode:
	return ((_inbox[0][1] >> 1) & 3) as MultiplayerPeer.TransferMode if not _inbox.is_empty() else MultiplayerPeer.TRANSFER_MODE_RELIABLE


func _get_packet_channel() -> int:
	return _inbox[0][1] >> 3 if not _inbox.is_empty() else 0


func _get_max_packet_size() -> int:
	return 60000


func _set_target_peer(p: int) -> void:
	_target = p


func _set_transfer_mode(m: MultiplayerPeer.TransferMode) -> void:
	_mode = m


func _get_transfer_mode() -> MultiplayerPeer.TransferMode:
	return _mode


func _set_transfer_channel(c: int) -> void:
	_channel = c


func _get_transfer_channel() -> int:
	return _channel


func _get_unique_id() -> int:
	return _id


func _is_server() -> bool:
	return _id == 1


func _is_server_relay_supported() -> bool:
	return false  # everybody already hears everybody


func _get_connection_status() -> MultiplayerPeer.ConnectionStatus:
	return _status


func _set_refuse_new_connections(on: bool) -> void:
	_refusing = on
	lock(on)


func _is_refusing_new_connections() -> bool:
	return _refusing


func _disconnect_peer(p: int, _force: bool) -> void:
	if _id == 1:
		_ws.send_text(JSON.stringify({"op": "kick", "id": p}))


func _close() -> void:
	_status = MultiplayerPeer.CONNECTION_DISCONNECTED
	_ws.close()
	_inbox.clear()
	_peers.clear()
