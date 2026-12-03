import * as THREE from 'three'

// ==================== 渲染器 ====================
const renderer = new THREE.WebGLRenderer({ antialias: false })
renderer.setPixelRatio(1)
renderer.setSize(window.innerWidth, window.innerHeight)
renderer.outputColorSpace = THREE.SRGBColorSpace
document.body.appendChild(renderer.domElement)

// ==================== 场景 ====================
const scene = new THREE.Scene()
scene.background = new THREE.Color(0x101018)

const camera = new THREE.PerspectiveCamera(
  50,
  window.innerWidth / window.innerHeight,
  0.1,
  1000
)
camera.position.set(2.3, 1.9, 3.1)
camera.lookAt(0, 0, 0)

// 载具
const vehicle = new THREE.Group()
scene.add(vehicle)

const body = new THREE.Mesh(
  new THREE.BoxGeometry(1.0, 0.5, 2.0),
  new THREE.MeshLambertMaterial({ color: 0xe8453c, flatShading: true })
)
body.position.set(0, 0.55, 0)
vehicle.add(body)

const cockpit = new THREE.Mesh(
  new THREE.BoxGeometry(0.85, 0.45, 1.0),
  new THREE.MeshLambertMaterial({ color: 0x2a2d3a, flatShading: true })
)
cockpit.position.set(0, 1.02, -0.15)
vehicle.add(cockpit)

const wheelGeometry = new THREE.CylinderGeometry(0.28, 0.28, 0.18, 8)
wheelGeometry.rotateZ(Math.PI / 2)
const wheelMaterial = new THREE.MeshLambertMaterial({
  color: 0x1a1a20,
  flatShading: true,
})

for (const x of [-0.55, 0.55]) {
  for (const z of [-0.62, 0.62]) {
    const wheel = new THREE.Mesh(wheelGeometry, wheelMaterial)
    wheel.position.set(x, 0.28, z)
    vehicle.add(wheel)
  }
}

// 地面
const ground = new THREE.Mesh(
  new THREE.PlaneGeometry(60, 60),
  new THREE.MeshLambertMaterial({ color: 0x3a4a3a })
)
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

// 创建深度纹理并挂载到 RT，供后处理阶段采样线性深度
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

// ==================== 后处理（全屏 Quad + 感知空间限色 + 深度描边） ====================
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
    // 感知空间描边色，使用 Vector3 避免被 ColorManagement 隐式做色彩空间转换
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

      // 2. 四邻域线性深度采样（上下左右各 1 像素）与相对深度差计算
      vec2 texelSize = 1.0 / uResolution;
      float centerDepth = readLinearDepth(vUv);
      float dL = readLinearDepth(vUv - vec2(texelSize.x, 0.0));
      float dR = readLinearDepth(vUv + vec2(texelSize.x, 0.0));
      float dU = readLinearDepth(vUv + vec2(0.0, texelSize.y));
      float dD = readLinearDepth(vUv - vec2(0.0, texelSize.y));

      // 拉普拉斯（二阶差分）：对平面的深度梯度不敏感，只对深度不连续处响应
      // 一阶差分 |dR-dL| 在远处地面（视线近乎平行地面）会误判为边缘，故改用二阶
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
// 置于正交相机 [-1, 0] 深度区间中点，避免落于近裁剪面边界
postQuad.position.z = -0.5
postScene.add(postQuad)

// 空格键切换后处理开关，便于对比原图与像素化描边效果
let postProcessEnabled = true

window.addEventListener('keydown', (event) => {
  if (event.code === 'Space' && !event.repeat) {
    event.preventDefault()
    postProcessEnabled = !postProcessEnabled
    console.log(`后处理: ${postProcessEnabled ? '开启' : '关闭'}`)
  }
})

// ==================== 主循环 ====================
const clock = new THREE.Clock()

function animate() {
  requestAnimationFrame(animate)
  const t = clock.getElapsedTime()
  vehicle.rotation.y = t * 0.4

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
