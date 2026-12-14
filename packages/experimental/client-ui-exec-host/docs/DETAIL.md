To run supported tools on another machine, enable **Plugins → More → SSH execution host**. This optional plugin is off by default. In the local VibeDev desktop app, open **Settings → SSH hosts**, or go to **New Session → Local machine** and choose **Add SSH host** or **Manage SSH hosts**. A browser can still offer OpenSSH aliases, but cannot manage or select hosts saved in the desktop app.

**Add a host or use an alias.** Enter a name, address, port and user. Use a key loaded in your local **SSH agent**, or select a local **Private key** file. VibeDev saves the path, not the key or a password. Enter an absolute remote working directory or leave it blank for the remote home directory. You can test and use aliases from `~/.ssh/config`, but edit them only in OpenSSH.

**Test connection** works even before you save. If the host key is unknown, check the host, port and single SHA256 fingerprint with the administrator over another trusted channel. Choose **Trust and continue** only if they match. VibeDev records the approved host key locally, separately from OpenSSH. A changed key blocks the connection; contact the administrator rather than trying to override it.

Testing or using a host may install Node.js, the execution service and, where supported, ripgrep in the remote user’s cache. The directory permission check is read-only: it creates no test file in the working directory. The result also shows whether the command sandbox and file search are available.

**Use in new session** checks the host and opens a fresh session in the verified directory. To choose a different folder, select the host under **New Session → Local machine**, browse to an existing directory and choose **Open**. Supported file operations, searches and Bash commands run there. The file tree, terminals and diffs still show your local project. Choose **Local machine** in the same menu to switch back, or start a new local session if you can’t switch.

Before renaming, changing the connection or deleting a saved host, switch sessions using it back to **Local machine**. Deleting the entry keeps the private key, trusted host keys and remote files.
