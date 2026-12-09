export interface UnitArgs { node: string; entry: string; socket: string; logFile: string; home: string | undefined }

const xml = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

export const LAUNCHD_LABEL = 'dev.callme-agent.daemon';

/** D3 macOS: launchd passes the listening socket as fd 0 (inetd mode, Wait=true). No KeepAlive: idle exit is allowed. */
export function launchdPlist(a: UnitArgs): string {
  const env = a.home ? `\n  <key>EnvironmentVariables</key><dict><key>CALLME_AGENT_HOME</key><string>${xml(a.home)}</string></dict>` : '';
  return `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>${LAUNCHD_LABEL}</string>
  <key>ProgramArguments</key>
  <array>
    <string>${xml(a.node)}</string>
    <string>${xml(a.entry)}</string>
    <string>daemon</string>
    <string>--fd</string>
    <string>0</string>
  </array>
  <key>inetdCompatibility</key>
  <dict>
    <key>Wait</key>
    <true/>
  </dict>
  <key>Sockets</key>
  <dict>
    <key>Listeners</key>
    <dict><key>SockPathName</key><string>${xml(a.socket)}</string><key>SockPathMode</key><integer>384</integer></dict>
  </dict>
  <key>StandardErrorPath</key><string>${xml(a.logFile)}</string>${env}
</dict>
</plist>
`;
}

/** D3 Linux: systemd user socket (Accept=no) passes fd 3 to the service. */
export function systemdUnits(a: UnitArgs): { socket: string; service: string } {
  const env = a.home ? `Environment=CALLME_AGENT_HOME=${a.home}\n` : '';
  return {
    socket: `[Unit]
Description=callme-agent daemon socket

[Socket]
ListenStream=${a.socket}
SocketMode=0600
DirectoryMode=0700
Accept=no

[Install]
WantedBy=sockets.target
`,
    service: `[Unit]
Description=callme-agent daemon
Requires=callme-agent.socket

[Service]
Type=simple
${env}ExecStart=${a.node} ${a.entry} daemon
StandardError=append:${a.logFile}
`,
  };
}
