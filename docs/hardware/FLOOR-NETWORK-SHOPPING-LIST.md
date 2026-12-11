# Floor Network Shopping List

Written 2026-12-10. Prices checked by web search on 2026-12-10, in USD.

Goal: every Robot Arm Set Pi and the lab iMac on one wired network, with internet through one small router.

Sized for 6 Sets plus the iMac, with spare ports.

Related: `docs/agent/LINES-DESIGN.md` (Per-Line Addressing On The Floor Network), `docs/prds/LOCAL-FIRST-1-C-FLOOR-SERVER.md`, `docs/prds/OT2-WIRED-1-PLAN.md`.

## What Plugs Into What

```
        Building Internet
   (wall jack, or Wi-Fi if no jack)
                 |
                 v  WAN
        +------------------+
        |  Router          |  LAN 10.42.0.1/24, DHCP with reservations
        |  GL.iNet Beryl AX|
        +------------------+
                 |  LAN port
                 v
        +-------------------------------------------+
        |  16-Port Gigabit Switch (unmanaged)       |
        +-------------------------------------------+
          |          |          |     ...      |          |
          v          v          v              v          v
      Lab iMac   Set 1 Pi   Set 2 Pi       Set 6 Pi    Spare ports
      10.42.0.2  eth0 .11   eth0 .12       eth0 .16    (laptop, OT-2 eth0, later)
                    |
                    | USB cable (unchanged, not on the switch)
                    v
                 Set 1 OT-2   (Pi eth1 169.254.42.1, point to point)
```

The OT-2 USB links stay exactly as they are.

Only each Pi's `eth0` and the iMac go on the switch.

## Shopping List

| Item | Recommended Model | Alternative | Qty | Approx. Price Each | Why |
| --- | --- | --- | --- | --- | --- |
| Router | GL.iNet Beryl AX (GL-MT3000) | TP-Link ER605 v2 (wired uplink only) | 1 | $99 list, often $70 | Web admin page, DHCP reservations, any LAN subnet, no subscription, no cloud login. Its WAN takes a wall cable or joins building Wi-Fi, so it works whether or not a jack exists near the robots. |
| Switch | Netgear GS316 (16-port gigabit, unmanaged) | TP-Link TL-SG116 | 1 | $70 (TL-SG116 about $86) | Plug and play, nothing to configure. 16 ports, see Why 16 Ports below. |
| Patch Cables, Pis | Cable Matters Cat6 snagless, 10 ft, 5-pack | Monoprice Cat6 snagless, 10 ft | 2 packs | $18 to $20 | 10 runs from switch to Pis, iMac, router and spares. |
| Patch Cable, iMac | Cat6 snagless, 25 ft | Any Cat6 25 ft | 1 | about $10 (not verified) | Covers the iMac if it sits farther from the switch than the Sets. |
| Uplink Cable | Cat6 snagless, 25 ft or 50 ft | Any Cat6 | 1 | about $10 to $15 (not verified) | Only if a building wall jack is used. Length depends on the jack, which nobody has located yet. |
| USB-Ethernet Adapter | None needed | TP-Link UE306 if ever needed | 0 | about $15 (not verified) | Pi 5 `eth0` is built-in gigabit. The 2017 iMac has built-in gigabit `en0`. The lab already owns two Realtek USB-Ethernet adapters as spares. |
| Small UPS (Optional) | APC Back-UPS BE600M1 | CyberPower ST425 | 1 | $80 to $93 (ST425 about $60) | Keeps router and switch up through short power blips. Optional. It does not keep the Pis, OT-2s or iMac up. |
| Cable Labels | Self-laminating wrap cable labels, pack | Brother P-touch tape labels | 1 pack | about $10 (not verified) | Label both ends of each cable: "Set 1 Pi", "iMac", "Uplink". |
| Hook-And-Loop Ties | Velcro One-Wrap ties, pack | Any reusable ties | 1 pack | about $8 (not verified) | Keeps cables off the bench and out of the arm's reach. |

### Totals

| Bundle | Approx. Total |
| --- | --- |
| Required (router, switch, cables, labels, ties) | about $230 to $260 |
| With the optional UPS | about $310 to $350 |

### Why 16 Ports

Six Set Pis, the iMac and the router link already fill 8 ports.

An 8-port switch would be full on day one of Set 6, with no spare.

16 ports leaves room for a laptop, wired OT-2 `eth0` links (R04 and B14 are on Wi-Fi today) and growth past 6 Sets.

The price gap between 8 and 16 ports is about $40.

### Why No PoE

Nothing on the floor is powered over Ethernet.

The Pi 5s use their own USB-C power supplies, so PoE adds cost for no benefit.

### Why The Beryl AX

It is a small travel router with a plain web admin page.

It runs on OpenWrt and needs no account, app or subscription.

Its WAN can be a cable or a Wi-Fi client link, switchable in the admin page.

`docs/prds/OT2-WIRED-1-PLAN.md` already chose this class of router for the same reason.

It has one LAN port, which goes straight into the switch.

Pick the ER605 instead only if a wall jack is confirmed; it has no Wi-Fi uplink.

The ER605 runs standalone without the Omada controller, but its menus are busier.

## Hardware Facts Used

| Fact | Source |
| --- | --- |
| Arm Pi is a Raspberry Pi 5 with built-in gigabit `eth0` | `services/robot-arm/CAMERA_STREAMING_HANDOFF.md`, `LOCAL-FIRST-1-C-FLOOR-SERVER.md` |
| Pi `eth1` is the OT-2 USB link, 169.254.42.1 | `LINES-DESIGN.md` |
| Lab iMac is a 2017 iMac with built-in Ethernet `en0` | `progress.txt` ("iMac-28, 2017 i5"), `OT2-WIRED-1-PLAN.md` |
| No known Ethernet jack near the robots | `OT2-WIRED-1-PLAN.md` |
| Pi `eth0` today runs a shared DHCP link 10.77.0.1/24 for the iMac at 10.77.0.81 | Floor memory notes, `services/floor-helper/README.md` |

## Setup Steps

1. Confirm the subnet and the uplink (see Decisions below).
2. Place the switch and router on a shelf central to the Sets, near an outlet.
3. Plug router and switch into the UPS, if bought.
4. Configure the router from a laptop: set LAN to `10.42.0.1/24`, set the DHCP pool to `.100` to `.199`, set the uplink (cable or building Wi-Fi), turn off the router's own Wi-Fi access point.
5. Connect the router LAN port to the switch.
6. On the arm Pi, turn off the `mac-link` shared profile on `eth0` and set `eth0` to a plain DHCP client. This step is required: a Pi still sharing DHCP on the switch would hand out wrong addresses to everyone.
7. Cable each Pi `eth0` and the iMac to the switch. Label both ends.
8. Add DHCP reservations by MAC: iMac at `.2`, Set N Pi at `.1N` (Set 1 = `.11`).
9. Renew DHCP on each device and check its address.
10. Move the iMac helper and the Pi port forward from `10.77.0.81` to `10.42.0.2` (`install_floor_forward.sh` takes `FLOOR_MAC_IP`; the helper's `lanHost` setting).
11. Check from each Pi: Tailscale up, the Funnel tunnel registered, BIMS on Vercel reachable, the iMac reachable at `10.42.0.2`.
12. Leave Pi Wi-Fi on for the first days as a fallback, then decide whether to turn it off.

Steps 6 and 10 change software on the Pi and the iMac and need Alejandro's go.

## Decisions For The User

| Decision | Default In This Doc |
| --- | --- |
| Subnet | `10.42.0.0/24`. Must not clash with the building network or Tailscale. |
| Where the router uplinks | Wall jack if one exists near the floor; building Wi-Fi otherwise. |
| How many Sets to plan for | 6, on a 16-port switch. |
| Buy the UPS | Optional; recommended if power blips are common in the lab. |
| Wire the OT-2s' own `eth0` too | Not in this list; the spare ports allow it later. |

## Not Verified

- Prices are search snapshots from 2026-12-10 and move often; recheck at checkout.
- Prices for the 25 ft and 50 ft cables, labels, ties and the UE306 adapter are estimates, not looked up.
- Whether a building Ethernet jack exists near the robots is unknown.
- The exact iMac model year comes from a progress note, not from the machine itself.
- Whether the building network already uses `10.42.0.0/24` is unknown; check before setup.
- If the router uplinks over Wi-Fi, the floor's link to the cloud is still a radio. The floor's local links (Pi to iMac) are fully wired either way.
