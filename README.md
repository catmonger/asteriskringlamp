# Asterisk Ring Lamp

An [OpenDeck](https://github.com/nekename/OpenDeck) plugin that flashes a button when a configured Asterisk extension is ringing.

## What it does

The plugin connects to Asterisk via the AMI (Asterisk Manager Interface) and watches for incoming calls on extensions you specify. When a matching extension starts ringing, the corresponding OpenDeck button flashes between two icon states and displays the caller ID. Returns to a steady idle icon once the call is answered or ends.

No dialplan changes needed — just a read-only AMI user on the Asterisk side.

**Note:** This has only been tested on Linux with OpenDeck. I haven't tested it with the official Elgato Stream Deck software, on macOS, or on Windows — it may work, but proceed with caution on those platforms.

## Installation

1. Make sure you have Node.js 20 or newer installed on the machine running OpenDeck.
2. On the Asterisk side, add a read-only AMI user in `/etc/asterisk/manager.conf`:

```ini
[asteriskringlamp]
secret = your-secure-password-here
read = call,dialplan
write =
deny = 0.0.0.0/0.0.0.0
permit = 127.0.0.1/255.255.255.255
```

Change `permit` to allow the IP of the machine running OpenDeck instead of `127.0.0.1` if it's remote. Consider enabling TLS for remote connections.

3. Install the plugin: copy the `org.codeberg.bmonty.asteriskringlamp.sdPlugin` directory into your OpenDeck plugins folder, then restart OpenDeck.
   - On Linux: `~/.local/share/com.elgato.StreamDeck/Plugins/` (or wherever your OpenDeck install puts plugins)
4. Drag the **Incoming Call Indicator** action from the plugin onto your OpenDeck keypad.
5. In the property inspector (click the action to open the settings panel), enter your Asterisk host, port (default `5038`), AMI username (`asteriskringlamp`), password, and the extension(s) or queue name to watch. Use comma-separated values for multiple patterns (e.g. `1001,1002,support`).
6. Click **Test Connection** to verify — you should get a success or error message.

## Usage

Once configured, the button sits idle. When the watched extension rings, the button flashes and shows the caller ID. When the call is answered or ends, it returns to idle.

If the AMI connection drops, the button stays idle and logs a warning. Reconnect is automatic.

## Troubleshooting

**Button never flashes when a call comes in.** Double-check that the extension pattern matches what Asterisk reports. You can test the AMI connection from the command line with `telnet <host> 5038` and logging in manually to see the event stream.

**AMI connection fails.** Verify the username, password, and port. If connecting remotely, make sure `permit` in `manager.conf` allows your machine's IP and that the Asterisk firewall isn't blocking port 5038.

**Caller ID not showing.** Make sure AMI is configured with `Events: call,dialplan` (this is set automatically by the plugin). Some Asterisk setups may need `showchannel` or `pjsip` details exposed — check the plugin logs for clues.

**Plugin logs.** Node.js plugin output goes to your OpenDeck plugin log file, typically at `<log_dir>/plugins/org.codeberg.bmonty.asteriskringlamp.sdPlugin.log`.