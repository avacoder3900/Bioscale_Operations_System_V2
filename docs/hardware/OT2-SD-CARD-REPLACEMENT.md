# OT-2 SD Card Replacement By Exact Clone

Written 2026-12-10.

This procedure moves an OT-2 onto a high-endurance microSD card with the exact same contents.

It copies the old card to an image file, then writes that image to the new card, byte for byte.

Nothing on the robot is updated, reflashed, reset or "fixed" during the swap.

The old card is the rollback.

It is never written to, and it stays labelled and stored until the new card has run clean.

## Why

B07 runs on a 2019 16 GB card (SC16G) that averages about 59 ms per write.

The robot server logs to a persistent journal, so the card is written constantly.

Opentrons ships journald with `Storage=persistent` and `SyncIntervalSec=30s` ([buildroot log_storage.conf](https://github.com/Opentrons/buildroot/blob/opentrons-develop/board/opentrons/ot2/rootfs-overlay/etc/systemd/journald.conf.d/log_storage.conf)).

Card write stalls froze B07 for 34 s on 2026-12-09 and for 13 s on 2026-12-10.

A high-endurance card is built for constant writes.

## Hard Rules

Never update or modify the OT-2 software.

No Opentrons App robot updates, no robot-server patches, no OS changes.

Do not reflash the card with an Opentrons image.

Do not run Factory Reset, deck calibration, or the Opentrons serial number script.

Opentrons' own replacement guide ends with "factory reset your robot's deck" ([OT-2R User Manual, Rev. December 2024, section 9.17, p. 208](https://insights.opentrons.com/hubfs/Products/OT-2/OT-2R%20User%20Manual.pdf)).

That step is for a freshly flashed blank card, so skip it here.

A clone already carries the calibration, serial number and hostname, because they live on the card's `/var` partition (see Partition Layout below).

Do not expand partitions on the new card.

Do not let Windows or macOS format, scan, repair or initialize either card.

## Partition Layout

The OT-2 card has a boot partition, two root file systems (A and B), a padding partition and a data partition ([genimage-ot2.cfg](https://github.com/Opentrons/buildroot/blob/opentrons-develop/board/opentrons/ot2/genimage-ot2.cfg)).

Boot is 40 MB, each root file system is 312 MB, padding is 20 MB, and the data partition is 14 GB ([genimage-ot2.cfg](https://github.com/Opentrons/buildroot/blob/opentrons-develop/board/opentrons/ot2/genimage-ot2.cfg); [ot2_defconfig](https://github.com/Opentrons/buildroot/blob/opentrons-develop/configs/ot2_defconfig) `BR2_TARGET_ROOTFS_EXT2_SIZE="312M"`).

The data partition is `/dev/mmcblk0p6`, mounted at `/var` ([post-build.sh](https://github.com/Opentrons/buildroot/blob/opentrons-develop/board/opentrons/ot2/post-build.sh)).

`/data`, `/root`, `/mnt`, the hostname and the machine info are all bind mounts from `/var` ([post-build.sh](https://github.com/Opentrons/buildroot/blob/opentrons-develop/board/opentrons/ot2/post-build.sh)).

So our step runner, the bridge, calibration, Wi-Fi settings, SSH keys and the hostname all sit on that one partition, and the clone copies it whole.

The root file systems are mounted read-only ([post-build.sh](https://github.com/Opentrons/buildroot/blob/opentrons-develop/board/opentrons/ot2/post-build.sh)).

### What Happens On A Bigger Card

Writing a 16 GB image to a 32 GB card leaves the partitions exactly as they were.

The extra 16 GB sits after the last partition as unallocated space that nothing uses.

The `/var` mount has the `x-systemd.growfs` option ([post-build.sh](https://github.com/Opentrons/buildroot/blob/opentrons-develop/board/opentrons/ot2/post-build.sh)).

That option grows the file system to fill its partition, not the partition to fill the card.

The partition is unchanged by the clone, so the file system stays the same size too.

Not fully verified: I found no partition-grow step in the Opentrons buildroot tree, but I did not read every boot script.

Expanding is not needed, because `/var` already has 14 GB.

Do not expand it, because that changes the card layout and breaks the "identical" guarantee.

## What To Buy

| Item | Pick | Approx. Price (US) |
| --- | --- | --- |
| Card (first choice) | Samsung PRO Endurance 32 GB microSDHC, MB-MJ32KA/AM (comes with SD adapter) | $12 list at Samsung US, shown out of stock there on 2026-12-10 ([Samsung US](https://www.samsung.com/us/computing/memory-storage/memory-cards/pro-endurance-adapter-microsdxc-32gb-mb-mj32ka-am)) |
| Card (alternative) | SanDisk High Endurance 32 GB microSDHC, SDSQQNR-032G-GN6IA (or -AN6IA with adapter) | $26 to $29 ([Walmart](https://www.walmart.com/ip/886498733), [CDW](https://www.cdw.com/product/sandisk-high-endurance-flash-memory-card-32-gb-microsdhc-uhs-i/6131862), [Best Buy Q&A](https://www.bestbuy.com/site/questions/sandisk-32gb-microsdhc-high-endurance-uhs-i-memory-card/10920594)) |
| Card reader | Any USB 3.0 reader with a full-size SD slot, used with the SD adapter | About $10 to $15 (not verified) |
| Tweezers | Plastic or anti-static tweezers | Lab stock |

Buy 32 GB, not 16 GB.

A "16 GB" card from another maker can be a few megabytes smaller than the old one, and then the image will not fit.

Buy four cards: one per robot plus one spare.

A reader with a full-size SD slot matters, because the SD adapter's lock switch is how we keep the old card read-only (see Step 4).

Prices change often, so check before ordering.

## Tools

The robot's own Allen key set, specifically the 2.5 mm hex driver ([OT-2R User Manual, section 9.17](https://insights.opentrons.com/hubfs/Products/OT-2/OT-2R%20User%20Manual.pdf)).

The robot's T10 Torx driver, which newer OT-2s use for the rear cover ([OT-2R User Manual, "Accessing the OT-2's rear electronics", p. 163](https://insights.opentrons.com/hubfs/Products/OT-2/OT-2R%20User%20Manual.pdf)).

A step stool if the robot is on a tall bench.

A small tray or labelled cup for screws, because some are shorter than others.

A phone camera for photos of cables and card orientation.

A label maker or tape and a pen.

On Windows: [Win32 Disk Imager 1.0](https://sourceforge.net/projects/win32diskimager/), run as Administrator.

At least 35 GB free on the workstation per robot.

## Before You Start

### Pick A Time

Allow about 1 hour of downtime per robot.

Rough split: 15 min to open and close the robot, 10 to 15 min to read the old card, 5 min to checksum, 10 to 15 min to write the new card, 10 min to verify, 10 min of post-checks.

The read and write times depend on the reader and card, and are estimates.

### Make Sure The Robot Is Idle

No protocol is running or paused in the Opentrons App.

Nothing else is driving it.

For B07, stop the Robot Arm loop and any Step Program run first, so the arm Pi and BIMS do not send it commands.

### Record The Current State (Read-Only)

These checks only read.

Save every output to a folder such as `C:\OT2-Card-Swap\B07\before\`.

In the Opentrons App, open Devices, then the robot, then take screenshots of:

1. The robot name.
2. The robot software version (Robot Settings, Advanced).
3. The IP address and Wi-Fi network (Robot Settings, Networking).
4. Calibration dates for deck, pipette offsets and tip lengths (Robot Settings, Calibration).

Do not press Update if the App offers one.

From PowerShell on the workstation, save the robot HTTP API answers (port 31950, no login):

```powershell
$ip = "<robot IP>"
$out = "C:\OT2-Card-Swap\B07\before"
New-Item -ItemType Directory -Force $out | Out-Null
foreach ($p in "health","networking/status","calibration/status","calibration/pipette_offset","calibration/tip_length") {
  $f = Join-Path $out (($p -replace "/","_") + ".json")
  curl.exe -s -H "Opentrons-Version: *" "http://${ip}:31950/$p" -o $f
}
```

Not verified on our robots: every endpoint on that list.

If one returns 404, look it up in `http://<robot IP>:31950/openapi.json` and drop it from the list.

If SSH to the robot already works from this workstation, save a read-only listing too:

```powershell
ssh root@<robot IP> "cat /etc/hostname; cat /var/serial; df -h /var; ls -la /data; ls -la /var/lib/dropbear" > C:\OT2-Card-Swap\B07\before\ssh.txt
ssh root@<robot IP> "cd /data && find . -type f | sort" > C:\OT2-Card-Swap\B07\before\data-files.txt
```

These commands only read and print.

The SSH host key is stored on the card (`/var/lib/dropbear`, per [post-build.sh](https://github.com/Opentrons/buildroot/blob/opentrons-develop/board/opentrons/ot2/post-build.sh)).

So after the swap, SSH connecting without a host key warning is itself proof the keys came across.

## Step By Step

### Step 1: Power Down

Wait at least 1 minute after the last robot activity, so the journal has synced.

If SSH works, the cleanest option is `ssh root@<robot IP> poweroff`, then wait until the lights go out.

Otherwise switch the robot off at its power switch.

Unplug the power cable ([OT-2R User Manual, section 9.17](https://insights.opentrons.com/hubfs/Products/OT-2/OT-2R%20User%20Manual.pdf)).

Photograph the rear cables, then unplug them ([OT-2R User Manual, section 9.17](https://insights.opentrons.com/hubfs/Products/OT-2/OT-2R%20User%20Manual.pdf)).

On B07, that includes the USB cable to the Robot Arm Pi.

What can go wrong: power loss in the middle of a write can corrupt a card ([Opentrons, Replacing the OT-2's SD card](https://support.opentrons.com/s/article/Replacing-the-OT-2-s-SD-card)).

Back out: nothing has changed yet, so plug everything back in.

### Step 2: Open The Rear Electronics Enclosure

Turn the robot around so the back faces you ([OT-2R User Manual, section 9.17](https://insights.opentrons.com/hubfs/Products/OT-2/OT-2R%20User%20Manual.pdf)).

Opentrons documents two cover designs, so check which screws your robot has.

Older style: remove the 4 hex screws on the top acrylic panel with the 2.5 mm driver, then slide and lift the panel off ([OT-2R User Manual, section 9.17](https://insights.opentrons.com/hubfs/Products/OT-2/OT-2R%20User%20Manual.pdf)).

Then remove the electronics enclosure cover screws, holding the top of the robot as the last two come out ([OT-2R User Manual, section 9.17](https://insights.opentrons.com/hubfs/Products/OT-2/OT-2R%20User%20Manual.pdf)).

The manual's photo marks some cover screws to leave in place, so match your robot to that photo.

Newer style: on the upper back, at the vent, remove the nine T10 Torx screws and pull the black metal panel off ([OT-2R User Manual, p. 163](https://insights.opentrons.com/hubfs/Products/OT-2/OT-2R%20User%20Manual.pdf)).

Some of those nine screws are shorter than the others, so keep them in order.

Inside, the green Raspberry Pi is on the left and the black central routing board is on the right ([OT-2R User Manual, p. 163](https://insights.opentrons.com/hubfs/Products/OT-2/OT-2R%20User%20Manual.pdf)).

The microSD card sits at the top edge of the Raspberry Pi ([OT-2R User Manual, section 9.17](https://insights.opentrons.com/hubfs/Products/OT-2/OT-2R%20User%20Manual.pdf)).

Touch the bare metal frame before reaching in, to discharge static (general practice, not from Opentrons).

What can go wrong: stripped screw heads.

Back out: stop and put the cover back on; the card has not been touched.

### Step 3: Remove The Old Card

Photograph the card in its slot, so you can match the orientation on the way back ([OT-2R User Manual, section 9.17](https://insights.opentrons.com/hubfs/Products/OT-2/OT-2R%20User%20Manual.pdf)).

Wedge the enclosure open with one hand and pull the card out with tweezers in the other ([OT-2R User Manual, section 9.17](https://insights.opentrons.com/hubfs/Products/OT-2/OT-2R%20User%20Manual.pdf)).

Label it right away, for example "B07 ORIGINAL 2019 SC16G, removed 2026-12-xx, DO NOT WRITE".

What can go wrong: dropping the card inside the robot.

Back out: power stays off; fish it out before doing anything else.

### Step 4: Read The Old Card To An Image File

Put the old card in the SD adapter.

Slide the adapter's lock switch to Lock.

Most readers honour the lock switch, which keeps Windows from writing to the card (it is enforced by the reader, not the card).

Plug the reader into the workstation.

Windows will likely say "You need to format the disk" for the Linux partitions.

Click Cancel every time.

If Windows offers to "Scan and fix" the drive, choose no.

Open Win32 Disk Imager as Administrator.

In Image File, enter a path such as `C:\OT2-Card-Swap\B07\B07-original-2026-12-xx.img`.

In Device, pick the drive letter of the card (it reads the whole card, not just that partition).

Leave "Read Only Allocated Partitions" unticked, so the image is the full card.

Click Read and wait.

Expected size: the full raw size of the old card, about 15.9 GB for a 16 GB card (not verified; the exact byte count is whatever the card reports).

Write the exact size in bytes on the checklist.

What can go wrong: a read error, which would mean the old card is already failing.

Back out: try a different reader once.

If it still fails, put the old card back in the robot unchanged and stop; do not run any repair tool on it.

### Step 5: Verify The Image

With the old card still in the reader and still locked, click Verify Only in Win32 Disk Imager.

It compares the image file to the card ([Win32 Disk Imager FAQ](https://answers.launchpad.net/win32-image-writer/+faq/2723)).

It must report that the image and the device match.

Then record a SHA-256 checksum of the image in PowerShell:

```powershell
Get-FileHash -Algorithm SHA256 "C:\OT2-Card-Swap\B07\B07-original-2026-12-xx.img" | Format-List | Out-File "C:\OT2-Card-Swap\B07\B07-original.sha256.txt"
```

Copy the image file to a second location, such as an external drive.

The image contains Wi-Fi passwords and SSH keys, so keep it off shared drives and cloud folders.

Eject the reader and set the old card aside, labelled.

What can go wrong: Verify Only reports a mismatch.

Back out: read the card again to a new file and verify again; the old card is still untouched.

### Step 6: Write The Image To The New Card

Label the new card first, for example "B07 CLONE 2026-12-xx".

Put the new card in the SD adapter, with the lock switch on Unlock.

Plug in the reader and cancel any Windows format prompt.

Double-check the Device letter is the new card, not another drive.

In Win32 Disk Imager, select the image file and click Write.

Wait for "Write Successful".

Alternative for this step: balenaEtcher, the tool Opentrons uses for writing OT-2 cards, writes the same image and checks it afterwards ([OT-2R User Manual, section 9.15](https://insights.opentrons.com/hubfs/Products/OT-2/OT-2R%20User%20Manual.pdf)).

Use it to write our image file only, never to flash an Opentrons download.

What can go wrong: a write error or a fake-capacity card.

Back out: try the spare card.

### Step 7: Verify The New Card

With the new card still in the reader, click Verify Only with the same image file selected.

It must report a match.

Verify Only compares the length of the image file only ([SourceForge ticket 50](https://sourceforge.net/p/win32diskimager/tickets/50/)).

That is exactly what we want: the first 16 GB of the new card equal the old card, and the rest is unused.

What can go wrong: a mismatch.

Back out: write again; if it fails twice, use the spare card.

### Step 8: Insert The New Card And Close Up

Insert the new card into the top of the Raspberry Pi in the same orientation as the photo ([OT-2R User Manual, section 9.17](https://insights.opentrons.com/hubfs/Products/OT-2/OT-2R%20User%20Manual.pdf)).

Before putting the metal panel back, find the gray grounding strap (upper right on current robots).

The strap must be sandwiched between the panel's unpainted area and the frame when the panel is fastened ([OT-2R User Manual, p. 163 and section 9.17](https://insights.opentrons.com/hubfs/Products/OT-2/OT-2R%20User%20Manual.pdf)).

Put the screws back in the holes they came from, short ones in their places.

Reconnect the rear cables as in the photo, then the power cable.

### Step 9: Power Up

Switch the robot on.

It should home on its own ([OT-2R User Manual, section 9.17](https://insights.opentrons.com/hubfs/Products/OT-2/OT-2R%20User%20Manual.pdf)).

Opentrons says first boot after a new card can take up to 10 minutes ([OT-2R User Manual, section 9.15](https://insights.opentrons.com/hubfs/Products/OT-2/OT-2R%20User%20Manual.pdf)).

A clone should boot like a normal restart, but wait the full 10 minutes before deciding it failed.

Do not run Factory Reset or deck calibration, even if a guide says to.

What can go wrong: the robot does not boot or does not appear on the network.

Back out: power off, put the old card back in, close up, power on; the robot is exactly as it was.

### Step 10: Post-Checks (Read-Only)

Save every output to `C:\OT2-Card-Swap\B07\after\`.

Run the same PowerShell block from Before You Start, with `$out` set to the `after` folder.

Run the same SSH commands, saving into the `after` folder.

Check each item:

1. The robot shows in the Opentrons App with the same name.
2. Same robot software version.
3. Same IP address and Wi-Fi network.
4. Same calibration dates for deck, pipette offsets and tip lengths.
5. SSH connects without a host key warning.
6. Same hostname and serial in `ssh.txt`.
7. `df -h /var` shows the same size as before.
8. `data-files.txt` lists the same files, including our step runner and bridge.

Some files in `/data` are rewritten on every boot (logs, the robot server database), so a few new or changed names there are normal.

A missing runner or bridge file is not normal.

Then a simple health check: home the robot from the Opentrons App.

For B07, run one normal Robot Arm cycle before calling it done.

What can go wrong: a version, calibration or network value differs.

Back out: power off and put the old card back; then report it before trying again.

### Step 11: Store The Rollback

Keep the old card in its labelled bag with its image checksum note.

Keep the image file and its copy.

Keep both until the new card has run clean for at least two weeks (suggested; adjust as needed).

Do not reuse, format or reflash the old card in that time.

## Linux And macOS Alternative

The lab iMac or a Linux box can do the same job with `dd`.

Disk names below are examples; confirm yours first or you can overwrite the wrong disk.

macOS: find the card with `diskutil list`, then `diskutil unmountDisk /dev/diskN`.

If macOS says the disk is not readable, click Ignore, never Initialize.

```sh
# Read the old card (macOS, raw device is faster)
sudo dd if=/dev/rdiskN of=B07-original.img bs=4m
shasum -a 256 B07-original.img > B07-original.sha256.txt
# Write the new card
diskutil unmountDisk /dev/diskM
sudo dd if=B07-original.img of=/dev/rdiskM bs=4m
# Verify: compare only the image length
sudo cmp -n "$(stat -f%z B07-original.img)" B07-original.img /dev/rdiskM && echo MATCH
```

```sh
# Linux
sudo dd if=/dev/sdX of=B07-original.img bs=4M status=progress
sha256sum B07-original.img > B07-original.sha256.txt
sudo dd if=B07-original.img of=/dev/sdY bs=4M status=progress conv=fsync
sudo cmp -n "$(stat -c%s B07-original.img)" B07-original.img /dev/sdY && echo MATCH
```

On Linux, `blockdev --setro /dev/sdX` before reading keeps the old card read-only in software.

## Per-Robot Checklist

Do B07 first.

Do B14 and R04 only after B07 has run clean on its new card.

| Step | B07 (Robot 3, Robot Arm) | B14 | R04 |
| --- | --- | --- | --- |
| Date | | | |
| Robot idle, arm loop and Step Program stopped | | n/a | n/a |
| Before screenshots and API files saved | | | |
| Old card removed and labelled | | | |
| Image file name | | | |
| Image size (bytes) | | | |
| Image SHA-256 (first 8 characters) | | | |
| Verify Only, old card vs image: match | | | |
| New card label | | | |
| Verify Only, new card vs image: match | | | |
| Grounding strap sandwiched | | | |
| Boots and homes | | | |
| Name, version, IP, Wi-Fi unchanged | | | |
| Calibration dates unchanged | | | |
| SSH without host key warning | | | |
| Runner and bridge files present in /data | | n/a | n/a |
| One normal run completed | | | |
| Old card stored at | | | |
| Image copies stored at | | | |
| Done by | | | |

## Not Verified

The exact image size of the old card; it is only known after the read.

Which cover design (hex or Torx) each of our robots has.

That every API endpoint listed works on our robot software version.

That nothing outside `fstab` grows the data partition at boot (no such step found).

Card reader prices.

## Sources

- [Opentrons OT-2R User Manual, Revision December 2024](https://insights.opentrons.com/hubfs/Products/OT-2/OT-2R%20User%20Manual.pdf): rear electronics access (p. 163), reflashing (section 9.15, p. 194), replacing the SD card (section 9.17, p. 208).
- [Opentrons support: Replacing the OT-2's SD card](https://support.opentrons.com/s/article/Replacing-the-OT-2-s-SD-card) (summary only; the page would not load here).
- [Opentrons buildroot, genimage-ot2.cfg](https://github.com/Opentrons/buildroot/blob/opentrons-develop/board/opentrons/ot2/genimage-ot2.cfg): partition layout.
- [Opentrons buildroot, post-build.sh](https://github.com/Opentrons/buildroot/blob/opentrons-develop/board/opentrons/ot2/post-build.sh): fstab, bind mounts, SSH host key location.
- [Opentrons buildroot, ot2_defconfig](https://github.com/Opentrons/buildroot/blob/opentrons-develop/configs/ot2_defconfig): root file system size.
- [Opentrons buildroot, log_storage.conf](https://github.com/Opentrons/buildroot/blob/opentrons-develop/board/opentrons/ot2/rootfs-overlay/etc/systemd/journald.conf.d/log_storage.conf): persistent journal.
- [Win32 Disk Imager](https://sourceforge.net/projects/win32diskimager/) and [ticket 50 on Verify length](https://sourceforge.net/p/win32diskimager/tickets/50/).
