# Installing Codename: Kaiju

Codename: Kaiju installs on a Linux computer with Docker already installed (Docker and Docker Compose, running). The Installer never installs or changes Docker. Updating with one click also needs OpenSSL 3, which Ubuntu has from 22.04 on; without it everything else works.

1. Open the release page of the version you want, on [the repo's releases](https://github.com/OffbeatOrphan/Codename-Kaiju/releases).
2. Copy its install line into a terminal, once, and type your password when `sudo` asks.

The line checks Docker and stops with plain words when Docker or Compose is missing or not running. It makes `~/codename-kaiju` (that version's compose file and your settings, all yours), picks a free port (1337 when free) and says which, starts Codename: Kaiju and waits until it answers, sets up the small helper service and adds a Codename: Kaiju icon. It ends by saying where Codename: Kaiju is on this computer and the address the TV will use. Open Codename: Kaiju from the icon; first-time setup starts by itself ([SETUP.md](SETUP.md)).

Codename: Kaiju is for use at home, on your own network. Don't forward its port from your router, and don't put it on the internet.

To remove Codename: Kaiju, copy the removal line from the same release page. It removes Codename: Kaiju's container, its images (the version before's too), the icon, the helper and its rescue program, and keeps `~/codename-kaiju` with your settings, so the install line run again puts Codename: Kaiju back as it was.

## To a newer version by hand, and back

Update now does this for you. By hand: on the newer version's release page, copy the removal line, then the install line.

An install over a kept `~/codename-kaiju` first copies your settings, and the `altmount` folder of version 0.8.0 or older when there is one, to a dated folder in `~/codename-kaiju/copies`, named with the version they come from, and says where. A copy that can't be made stops the install, with nothing changed. The copies hold your passwords, so only you can open them; the install never deletes one. A copy or backup of `~/codename-kaiju`, made by you or by a backup program, holds all the logins as well: keep it as private as the folder itself, and never hand it to anyone. An update by Update now makes such a copy too; updates keep the last 3 they made (and the one Go back needs), and write what they did to `~/codename-kaiju/update.log`. Go back on the Account page makes one too, of the settings you leave.

To go back, follow the copy's `HOW-TO-GO-BACK.txt` (the install shows the same words at its end; when the same version is installed again, those of the last older version's copy):

1. Copy the removal line on the release page of the version you have now.
2. Copy the line in `HOW-TO-GO-BACK.txt`. It sets the newer settings aside in a folder named `left-...` and puts the copied ones back, with the old compose file. An older version may not read settings a newer one has changed, and 0.8.0 and older need their own `altmount` folder back too, so don't skip it.
3. Copy the install line on the old version's release page.

Going back to version 0.4.0 or older restores the settings from before the update to a version that did not require a login, which can reopen your settings without a sign-in.
