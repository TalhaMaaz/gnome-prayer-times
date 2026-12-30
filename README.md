# Prayer Times for GNOME

Shows your masjid's **jamaat times** in the GNOME top bar and rings a **full-screen alarm** before each jamaat.

![The full-screen alarm](docs/alarm.png)

![Today's times in the top bar menu](docs/menu.png)

## What it does

- **Next jamaat in the top bar,** with a countdown
- **Full-screen alarm** before each jamaat (15 minutes by default) with sound. It raises the volume and screen brightness, then puts them back.
- **Snooze** with Space, or **turn off** with Ctrl+Space
- **Jummah** replaces Dhuhr on Fridays
- **Turn off just the next alarm** from the menu
- **Your own alarm sound,** volume, snooze length and alarm time

You type in the times yourself. It doesn't calculate them from your location, because jamaat times differ between masjids. Update them when your masjid changes its timetable.

## Privacy

It has no internet access code and doesn't use your location. Your times are stored only in your own GNOME settings.

## Install

You need GNOME 50. Tested on Ubuntu 26.04.

```bash
git clone https://github.com/TalhaMaaz/gnome-prayer-times.git
cd gnome-prayer-times
./install.sh
```

Log out and back in, then turn it on:

```bash
gnome-extensions enable prayer-times@talhamaaz.github.io
```

Click the top bar item and choose **Edit** to enter your times.

## Good to know

- **It doesn't ring while the screen is locked,** the lid is closed or the computer is asleep. If you come back before the jamaat, it rings then.
- An alarm nobody answers stops after 2 minutes.

## Uninstall

```bash
gnome-extensions uninstall prayer-times@talhamaaz.github.io
```

## License

[GPL-3.0](LICENSE)
