# Official bundle app keys for the backend on the boat.dev VM.
# References into the "Aomi Dev" vault. Never add a production value here.

schema = 1

[apps.cambrian]
CAMBRIAN_API_KEY = "{{ op://Aomi Dev/Official Apps/CAMBRIAN_API_KEY }}"

[apps.vaultsfyi]
VAULTS_FYI_API_KEY = "{{ op://Aomi Dev/Official Apps/VAULTS_FYI_API_KEY }}"

[apps.dune]
DUNE_API_KEY = "{{ op://Aomi Dev/Official Apps/DUNE_API_KEY }}"

[apps.lifi]
LIFI_API_KEY = "{{ op://Aomi Dev/Official Apps/LIFI_API_KEY }}"

[apps.neynar]
NEYNAR_API_KEY = "{{ op://Aomi Dev/Official Apps/NEYNAR_API_KEY }}"

[apps.stablefx]
STABLEFX_API_KEY = "{{ op://Aomi Dev/Official Apps/STABLEFX_API_KEY }}"

[apps.x]
X_API_KEY = "{{ op://Aomi Dev/Official Apps/X_API_KEY }}"

[apps.zerox]
ZEROX_API_KEY = "{{ op://Aomi Dev/Official Apps/ZEROX_API_KEY }}"
