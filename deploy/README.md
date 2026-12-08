`seed.db` (made by scripts/fly-setup.sh, never committed) is the Mac's database, copied into the image once so the
first cloud boot starts with your full trade history. scripts/cloud-start.sh uses it only when the Fly volume has no
database yet; the setup script deletes it after the first successful deploy.
