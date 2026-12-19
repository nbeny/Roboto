# Demarre la simulation complete et attend qu'elle soit prete.
#
# Usage :
#   .\scripts\sim.ps1              # simulation, a visualiser dans Foxglove
#   .\scripts\sim.ps1 -Dashboard   # idem, plus l'API et le tableau de bord web
#   .\scripts\sim.ps1 -Dashboard -ApiPort 8081   # si le port 8080 est deja pris
#   .\scripts\sim.ps1 -Stop        # tout arreter
#
# Les ports ne sont ouverts que sur cette machine (127.0.0.1) : ni Foxglove ni rosbridge
# ne demandent de mot de passe.

param(
    [switch]$Dashboard,
    [int]$ApiPort = 8080,
    [switch]$Stop
)

$ErrorActionPreference = 'Stop'

$repository = Split-Path -Parent $PSScriptRoot
$container = 'roboto'
$setup = 'source /workspace/ros2/install/setup.bash'

function Assert-Success([string]$What) {
    if ($LASTEXITCODE -ne 0) { throw "Echec : $What" }
}

function Remove-Simulation {
    if (docker ps -aq --filter "name=^$container`$") { docker rm -f $container | Out-Null }
}

docker version --format '{{.Server.Version}}' | Out-Null
Assert-Success 'Docker ne repond pas. Lance Docker Desktop puis reessaie.'

if ($Stop) {
    Remove-Simulation
    Write-Host 'Simulation arretee.'
    return
}

if (-not (docker images -q roboto-ros2:jazzy)) {
    Write-Host 'Construction de l''image ROS 2 (longue, une seule fois)...' -ForegroundColor Yellow
    docker build -t roboto-ros2:jazzy (Join-Path $repository 'docker/ros2')
    Assert-Success 'construction de l''image ROS 2'
}
if (-not (docker images -q roboto-sim:jazzy)) {
    Write-Host 'Construction de l''image de simulation (une seule fois)...' -ForegroundColor Yellow
    docker build -t roboto-sim:jazzy (Join-Path $repository 'docker/simulation')
    Assert-Success 'construction de l''image de simulation'
}
if (-not (Test-Path (Join-Path $repository 'ros2/install/setup.bash'))) {
    Write-Host 'Compilation de l''espace ROS 2 (une seule fois)...' -ForegroundColor Yellow
    docker run --rm -v "${repository}:/workspace" -w /workspace/ros2 roboto-ros2:jazzy colcon build
    Assert-Success 'compilation de l''espace ROS 2'
}

Remove-Simulation
$ports = @('-p', '127.0.0.1:8765:8765', '-p', '127.0.0.1:9090:9090')
if ($Dashboard) { $ports += @('-p', "127.0.0.1:${ApiPort}:8080") }
docker run -d --name $container @ports `
    -v "${repository}:/workspace" -w /workspace roboto-sim:jazzy `
    bash -c "$setup && exec ros2 launch simulation/launch/autonomy.launch.py" | Out-Null
Assert-Success 'demarrage du conteneur (si un port est deja pris : -ApiPort pour l''API)'

Write-Host 'Demarrage du robot virtuel (une a deux minutes)...'
$probe = "$setup; timeout 10 ros2 lifecycle get /bt_navigator 2>&1 | grep -q '^active' && " +
    "timeout 10 ros2 topic echo /robot_core/state --once 2>&1 | grep -q NAVIGATING"
$deadline = (Get-Date).AddMinutes(4)
$ready = $false
while (-not $ready -and (Get-Date) -lt $deadline) {
    if (-not (docker ps -q --filter "name=^$container`$")) { break }
    docker exec $container /entrypoint.sh bash -c $probe
    $ready = $LASTEXITCODE -eq 0
    if (-not $ready) { Start-Sleep -Seconds 2 }
}
if (-not $ready) {
    docker logs --tail 40 $container
    throw "La simulation n'est pas prete. Journal complet : docker logs $container"
}

Write-Host ''
Write-Host 'Robot pret.' -ForegroundColor Green
Write-Host '  Foxglove  : Open connection > Foxglove WebSocket > ws://localhost:8765'
Write-Host '  Affichage : importer simulation/foxglove/roboto.json'
Write-Host '  Arreter   : .\scripts\sim.ps1 -Stop'

if ($Dashboard) {
    Push-Location (Join-Path $repository 'api')
    try {
        if (-not (Test-Path 'node_modules')) { npm ci; Assert-Success 'installation de l''API' }
        npm run build
        Assert-Success 'compilation de l''API'
    } finally { Pop-Location }
    # Dans le conteneur : l'API s'arrete ainsi en meme temps que la simulation.
    docker exec -d -w /workspace/api $container node dist/index.js
    Assert-Success 'demarrage de l''API'

    Push-Location (Join-Path $repository 'web')
    try {
        if (-not (Test-Path 'node_modules')) { npm ci; Assert-Success 'installation du tableau de bord' }
        Write-Host '  Tableau de bord : http://localhost:3000 (Ctrl-C pour le fermer)'
        $env:NEXT_PUBLIC_API_BASE = "http://127.0.0.1:$ApiPort"
        npm run dev
    } finally { Pop-Location }
}
