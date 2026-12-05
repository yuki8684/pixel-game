import * as THREE from 'three'
import { GLTFLoader } from 'three/addons/loaders/GLTFLoader.js'

// ==================== 渲染器 ====================
const renderer = new THREE.WebGLRenderer({ antialias: false })
renderer.setPixelRatio(1)
renderer.setSize(window.innerWidth, window.innerHeight)
renderer.outputColorSpace = THREE.SRGBColorSpace
document.body.appendChild(renderer.domElement)

// ==================== 场景 ====================
const scene = new THREE.Scene()
scene.background = new THREE.Color(0x101018)

// 相机相对载具的固定偏移与注视点偏移（车后方 +Z 7 单位、上方 3 单位，看向车前方 -Z 4 单位）
const CAM_OFFSET = new THREE.Vector3(0, 3.0, 7.0)
const LOOK_OFFSET = new THREE.Vector3(0, 0, -4.0)

const camera = new THREE.PerspectiveCamera(
  50,
  window.innerWidth / window.innerHeight,
  0.1,
  1000
)
camera.position.copy(CAM_OFFSET)
camera.lookAt(LOOK_OFFSET)

// 载具：从 GLB 加载（Blender 导出 +Y Up，车头朝 -Z，原点在车底中心，360 面）
// vehicle 这个 Group 是驾驶逻辑的唯一挂载点，不要改成直接操作模型
const vehicle = new THREE.Group()
scene.add(vehicle)

const wheels = []

try {
  const gltf = await new GLTFLoader().loadAsync(
    `${import.meta.env.BASE_URL}models/car.glb`
  )
  gltf.scene.traverse((obj) => {
    if (!obj.isMesh) return
    // GLB 的 baseColorFactor 色彩空间与 Lambert 预期不一致，继承过来会偏色（实测车身发粉）；
    // 直接按部件名给纯色，保证与场景其余部分同一套 Lambert 光照体系
    let color = 0xffffff
    if (/body/i.test(obj.name)) color = 0xe8453c
    else if (/cabin/i.test(obj.name)) color = 0x2a2d3a
    else if (/wheel/i.test(obj.name)) color = 0x1a1a20

    const src = obj.material
    obj.material = new THREE.MeshLambertMaterial({ color, flatShading: true })
    src.dispose()
    if (/^Wheel_/i.test(obj.name)) wheels.push(obj)
  })
  vehicle.add(gltf.scene)
  console.log(`载具已加载：${wheels.length} 个轮子可独立转动`)
} catch (err) {
  console.error('载具 GLB 加载失败', err)
}

// 地面：200×200，够车开出视野，地平线也接近真实位置
// 棋盘格用 onBeforeCompile 注入到 Lambert 材质，保留原有光照；
// 关键在于距离淡出：远处的格子小于一个渲染像素，若不淡出会产生摩尔纹噪点
const groundMaterial = new THREE.MeshLambertMaterial({ color: 0x3a4a3a })
groundMaterial.onBeforeCompile = (shader) => {
  shader.uniforms.uCellSize = { value: 4.0 }
  shader.uniforms.uFadeNear = { value: 18.0 }
  shader.uniforms.uFadeFar = { value: 34.0 }
  shader.uniforms.uCheckStrength = { value: 1.6 }

  shader.vertexShader = shader.vertexShader
    .replace('#include <common>', '#include <common>\nvarying vec3 vWorldPos;')
    .replace(
      '#include <begin_vertex>',
      '#include <begin_vertex>\nvWorldPos = (modelMatrix * vec4(position, 1.0)).xyz;'
    )

  shader.fragmentShader = shader.fragmentShader
    .replace(
      '#include <common>',
      `#include <common>
       varying vec3 vWorldPos;
       uniform float uCellSize;
       uniform float uFadeNear;
       uniform float uFadeFar;
       uniform float uCheckStrength;`
    )
    .replace(
      '#include <color_fragment>',
      `#include <color_fragment>
       {
         vec2 cell = floor(vWorldPos.xz / uCellSize);
         float checker = mod(cell.x + cell.y, 2.0);
         float dist = distance(vWorldPos, cameraPosition);
         float fade = 1.0 - smoothstep(uFadeNear, uFadeFar, dist);
         vec3 checkColor = mix(diffuseColor.rgb * uCheckStrength, diffuseColor.rgb, checker);
         diffuseColor.rgb = mix(diffuseColor.rgb, checkColor, fade);
       }`
    )
}

const ground = new THREE.Mesh(new THREE.PlaneGeometry(200, 200), groundMaterial)
ground.rotation.x = -Math.PI / 2
ground.position.y = 0
scene.add(ground)

// 用于验证限色色带与曲面描边的测试球体
const testSphere = new THREE.Mesh(
  new THREE.SphereGeometry(0.7, 32, 24),
  new THREE.MeshLambertMaterial({ color: 0x4a90d9 })
)
testSphere.position.set(2.4, 0.7, -1.4)
scene.add(testSphere)

// 在 320×180 低分辨率下 GridHelper 会产生严重的摩尔纹噪点，此处暂时注释
// const grid = new THREE.GridHelper(60, 60, 0x666666, 0x333333)
// grid.position.y = 0.002
// scene.add(grid)

// 光照
const directionalLight = new THREE.DirectionalLight(0xffffff, 2.0)
directionalLight.position.set(3, 5, 2)
scene.add(directionalLight)

const ambientLight = new THREE.AmbientLight(0xffffff, 0.6)
scene.add(ambientLight)

// ==================== RT（低分辨率渲染目标 + 深度纹理） ====================
// 固定渲染分辨率为 320×180，不随窗口尺寸变化
const RENDER_WIDTH = 320
const RENDER_HEIGHT = 180

const depthTexture = new THREE.DepthTexture(RENDER_WIDTH, RENDER_HEIGHT)
depthTexture.format = THREE.DepthFormat
depthTexture.type = THREE.UnsignedIntType
depthTexture.minFilter = THREE.NearestFilter
depthTexture.magFilter = THREE.NearestFilter

const renderTarget = new THREE.WebGLRenderTarget(RENDER_WIDTH, RENDER_HEIGHT, {
  minFilter: THREE.NearestFilter,
  magFilter: THREE.NearestFilter,
  generateMipmaps: false,
  depthBuffer: true,
  depthTexture,
})

// ==================== 后处理（全屏 Quad + 感知空间限色 + 拉普拉斯深度描边） ====================
const postScene = new THREE.Scene()
const postCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1)

const postMaterial = new THREE.ShaderMaterial({
  uniforms: {
    tDiffuse: { value: renderTarget.texture },
    tDepth: { value: renderTarget.depthTexture },
    uResolution: { value: new THREE.Vector2(RENDER_WIDTH, RENDER_HEIGHT) },
    uCameraNear: { value: camera.near },
    uCameraFar: { value: camera.far },
    uLevels: { value: 16.0 },
    uDepthThreshold: { value: 0.02 },
    uOutlineColor: { value: new THREE.Vector3(0.04, 0.04, 0.07) },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;

    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
    }
  `,
  fragmentShader: /* glsl */ `
    uniform sampler2D tDiffuse;
    uniform sampler2D tDepth;
    uniform vec2 uResolution;
    uniform float uCameraNear;
    uniform float uCameraFar;
    uniform float uLevels;
    uniform float uDepthThreshold;
    uniform vec3 uOutlineColor;
    varying vec2 vUv;

    // 将非线性深度缓冲值 [0, 1] 还原为视图空间线性深度
    float readLinearDepth(vec2 uv) {
      float d = texture2D(tDepth, uv).x;
      float z_ndc = d * 2.0 - 1.0;
      return (2.0 * uCameraNear * uCameraFar) /
        (uCameraFar + uCameraNear - z_ndc * (uCameraFar - uCameraNear));
    }

    void main() {
      // 1. 采样颜色并在感知空间（gamma 空间）做 16 档限色
      vec4 texel = texture2D(tDiffuse, vUv);
      vec3 color = max(texel.rgb, vec3(0.0));
      vec3 perceptual = pow(color, vec3(1.0 / 2.2));
      vec3 quantized = floor(perceptual * uLevels + 0.5) / uLevels;

      // 2. 四邻域二阶拉普拉斯相对深度差检测边缘，避免远处地面斜坡误判
      vec2 texelSize = 1.0 / uResolution;
      float centerDepth = readLinearDepth(vUv);
      float dL = readLinearDepth(vUv - vec2(texelSize.x, 0.0));
      float dR = readLinearDepth(vUv + vec2(texelSize.x, 0.0));
      float dU = readLinearDepth(vUv + vec2(0.0, texelSize.y));
      float dD = readLinearDepth(vUv - vec2(0.0, texelSize.y));

      float lap = abs(dR + dL - 2.0 * centerDepth) + abs(dU + dD - 2.0 * centerDepth);
      float rel = lap / max(centerDepth, 1e-4);
      float isEdge = step(uDepthThreshold, rel);

      // 3. 在同一感知空间内混合限色结果与描边色，再统一转回线性空间
      vec3 finalPerceptual = mix(quantized, uOutlineColor, isEdge);
      vec3 linearColor = pow(finalPerceptual, vec3(2.2));

      gl_FragColor = vec4(linearColor, texel.a);

      // 按 renderer.outputColorSpace（SRGBColorSpace）编码输出，确保开关后处理时亮度无跳变
      #include <colorspace_fragment>
    }
  `,
  depthTest: false,
  depthWrite: false,
})

const postQuad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), postMaterial)
postQuad.position.z = -0.5
postScene.add(postQuad)

// ==================== 驾驶控制 & 相机跟随 + 像素吸附 ====================
const MAX_FORWARD_SPEED = 6.0 // 前进最高速（单位/秒）
const MAX_BACKWARD_SPEED = 3.0 // 后退最高速（单位/秒）
const TURN_SPEED = 1.8 // 转向角速度（弧度/秒）
const ACCEL = 9.0 // 加速度（单位/秒²），决定起步冲劲
const BRAKE = 14.0 // 刹车/反向加速度
const DRAG = 6.0 // 松开按键后的自然减速

let currentSpeed = 0 // 当前速度：由加减速模型驱动，不再瞬时归零

// 调试入口：在浏览器 Console 里改 window.TUNING 的字段即可实时生效，无需改代码
// 例：TUNING.accel = 15    TUNING.maxForward = 9    TUNING.turn = 2.4
const TUNING = {
  maxForward: MAX_FORWARD_SPEED,
  maxBackward: MAX_BACKWARD_SPEED,
  turn: TURN_SPEED,
  accel: ACCEL,
  brake: BRAKE,
  drag: DRAG,
}
window.TUNING = TUNING

// 按键状态对象，由 keydown / keyup 持续维护
const keys = {
  forward: false,
  backward: false,
  left: false,
  right: false,
}

let postProcessEnabled = true
let pixelSnapEnabled = false // 按 R 切换相机像素吸附，默认关闭：透视投影下无法完美对齐（见 docs/PROGRESS.md）

// 状态 HUD：左上角显示当前开关状态，避免"不知道现在是开还是关"
const hud = document.createElement('div')
hud.style.cssText =
  'position:fixed;left:10px;top:10px;z-index:10;pointer-events:none;' +
  'font:12px/1.6 ui-monospace,Consolas,monospace;color:#9fd8b0;' +
  'text-shadow:0 0 4px #000,0 0 2px #000;letter-spacing:.5px'
document.body.appendChild(hud)

function updateHud() {
  hud.textContent =
    `SNAP ${pixelSnapEnabled ? 'ON ' : 'OFF'}` +
    `  ·  POST ${postProcessEnabled ? 'ON ' : 'OFF'}` +
    `  ·  [R] 防抖  [空格] 后处理`
}
updateHud()

function setKeyState(code, pressed) {
  switch (code) {
    case 'KeyW':
    case 'ArrowUp':
      keys.forward = pressed
      return true
    case 'KeyS':
    case 'ArrowDown':
      keys.backward = pressed
      return true
    case 'KeyA':
    case 'ArrowLeft':
      keys.left = pressed
      return true
    case 'KeyD':
    case 'ArrowRight':
      keys.right = pressed
      return true
    default:
      return false
  }
}

window.addEventListener('keydown', (event) => {
  if (event.code === 'Space' && !event.repeat) {
    event.preventDefault()
    postProcessEnabled = !postProcessEnabled
    console.log(`后处理: ${postProcessEnabled ? '开启' : '关闭'}`)
    updateHud()
    return
  }

  if (event.code === 'KeyR' && !event.repeat) {
    pixelSnapEnabled = !pixelSnapEnabled
    console.log(`相机像素吸附: ${pixelSnapEnabled ? '开启' : '关闭'}`)
    updateHud()
    return
  }

  if (setKeyState(event.code, true) && event.code.startsWith('Arrow')) {
    event.preventDefault()
  }
})

window.addEventListener('keyup', (event) => {
  setKeyState(event.code, false)
})

// 窗口失焦时清空按键状态，防止切窗导致按键卡住
window.addEventListener('blur', () => {
  keys.forward = false
  keys.backward = false
  keys.left = false
  keys.right = false
})

// 相机跟随与像素吸附复用的向量
// smoothCamPos / smoothLookAt 仅保存连续 lerp 内部状态，绝不被像素量化污染
const UP_AXIS = new THREE.Vector3(0, 1, 0)
const desiredCamPos = new THREE.Vector3()
const desiredLookAt = new THREE.Vector3()
const smoothCamPos = CAM_OFFSET.clone()
const smoothLookAt = LOOK_OFFSET.clone()
const snappedCamPos = new THREE.Vector3()
const snappedLookAt = new THREE.Vector3()
const snapDelta = new THREE.Vector3()

function updateVehicle(dt) {
  const throttle = (keys.forward ? 1 : 0) - (keys.backward ? 1 : 0)

  if (throttle > 0) {
    currentSpeed += TUNING.accel * dt
  } else if (throttle < 0) {
    currentSpeed -= TUNING.brake * dt
  } else {
    // 无输入时按阻力自然衰减，不会瞬间停住
    const drag = TUNING.drag * dt
    currentSpeed =
      Math.abs(currentSpeed) <= drag
        ? 0
        : currentSpeed - Math.sign(currentSpeed) * drag
  }
  currentSpeed = THREE.MathUtils.clamp(
    currentSpeed,
    -TUNING.maxBackward,
    TUNING.maxForward
  )

  const speed = currentSpeed
  if (Math.abs(speed) > 0.05) {
    let steer = 0
    if (keys.left) steer += 1
    if (keys.right) steer -= 1

    // 倒车时反向转向，符合直觉
    const turnSign = speed > 0 ? 1 : -1
    // 高速时转向变迟钝，避免高速原地打转
    const speedFactor = 1 - 0.35 * (Math.abs(speed) / TUNING.maxForward)
    vehicle.rotation.y += steer * turnSign * TUNING.turn * speedFactor * dt

    // 沿载具当前朝向（车头朝 -Z）做帧率无关积分
    const yaw = vehicle.rotation.y
    vehicle.position.x += -Math.sin(yaw) * speed * dt
    vehicle.position.z += -Math.cos(yaw) * speed * dt

    // 轮子滚动：几何已沿 X 轴烘焙，绕局部 X 轴转即滚动；半径 0.28
    if (wheels.length > 0) {
      const spin = (speed * dt) / 0.28
      for (const w of wheels) w.rotation.x += spin
    }
  }
}

function updateCamera(dt) {
  const yaw = vehicle.rotation.y
  const lerpAlpha = 1 - Math.pow(0.001, dt)

  // 仅更新连续 lerp 状态，不直接写入量化结果
  desiredCamPos
    .copy(CAM_OFFSET)
    .applyAxisAngle(UP_AXIS, yaw)
    .add(vehicle.position)
  smoothCamPos.lerp(desiredCamPos, lerpAlpha)

  desiredLookAt
    .copy(LOOK_OFFSET)
    .applyAxisAngle(UP_AXIS, yaw)
    .add(vehicle.position)
  smoothLookAt.lerp(desiredLookAt, lerpAlpha)

  camera.position.copy(smoothCamPos)
  camera.lookAt(smoothLookAt)
}

function applyCameraPixelSnap() {
  if (!pixelSnapEnabled) return

  // 1. 计算相机到注视点的距离及单渲染像素对应的世界尺寸
  const camDist = smoothCamPos.distanceTo(smoothLookAt)
  const worldPerPixel =
    (2.0 * Math.tan(THREE.MathUtils.degToRad(camera.fov / 2)) * camDist) /
    RENDER_HEIGHT

  if (worldPerPixel <= 0) return

  // 2. 将相机位置 x/y/z 量化到 worldPerPixel 的整数倍
  snappedCamPos.set(
    Math.round(smoothCamPos.x / worldPerPixel) * worldPerPixel,
    Math.round(smoothCamPos.y / worldPerPixel) * worldPerPixel,
    Math.round(smoothCamPos.z / worldPerPixel) * worldPerPixel
  )

  // 3. 将同一量化位移同步施加到注视点，避免独立舍入的相位差造成朝向轻微摇晃
  snapDelta.subVectors(snappedCamPos, smoothCamPos)
  snappedLookAt.copy(smoothLookAt).add(snapDelta)

  camera.position.copy(snappedCamPos)
  camera.lookAt(snappedLookAt)
}

// ==================== 主循环 ====================
const clock = new THREE.Clock()

function animate() {
  requestAnimationFrame(animate)

  // 每帧仅调用一次 getDelta()，并限制单帧上限防止切后台回来产生大幅跳变
  const dt = Math.min(clock.getDelta(), 0.1)

  updateVehicle(dt)
  updateCamera(dt)
  applyCameraPixelSnap()

  if (postProcessEnabled) {
    // Pass 1：将 3D 场景的颜色与深度写入 320×180 RT
    renderer.setRenderTarget(renderTarget)
    renderer.render(scene, camera)

    // Pass 2：全屏 Quad 读取颜色 RT 与深度纹理，执行限色与深度描边并输出到屏幕
    renderer.setRenderTarget(null)
    renderer.render(postScene, postCamera)
  } else {
    // 关闭后处理时直接渲染原场景到屏幕
    renderer.setRenderTarget(null)
    renderer.render(scene, camera)
  }
}

animate()

// 窗口缩放时仅更新相机宽高比与画布尺寸，RT 保持 320×180 不变
window.addEventListener('resize', () => {
  const width = window.innerWidth
  const height = window.innerHeight
  camera.aspect = width / height
  camera.updateProjectionMatrix()
  renderer.setSize(width, height)
})
