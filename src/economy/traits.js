// Applies the species' trait levels to the simulation's shader uniforms.
// The sim reads these every tick, so a purchase takes effect on the next tick (HP and energy
// apply to units as they respawn).

import { CONFIG } from '../config.js';

export function applyTraits(sim, levels) {
  const u = CONFIG.units;
  const t = CONFIG.economy.traits;
  const units = sim.unitsPass.uniforms;
  const dep = sim.depositPass.uniforms;
  units.uSpeed.value = u.speed * (1 + t.speedPerLevel * levels.speed);
  units.uMaxHp.value = u.maxHp + t.armorPerLevel * levels.armor;
  units.uMaxEnergy.value = u.maxEnergy * (1 + t.staminaPerLevel * levels.stamina);
  dep.uDig.value = u.digStrength * (1 + t.jawsDigPerLevel * levels.jaws);
  sim.worldPass.uniforms.uHardFactor.value = Math.min(1, u.hardDigFactor + t.jawsHardPerLevel * levels.jaws);
  dep.uLay.value = u.layAmount * (1 + t.voicePerLevel * levels.voice);
}
