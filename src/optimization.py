"""
src/optimization.py

Standard numerical optimization routines for transform coding rate-distortion
trade-offs using Lagrangian multiplier methods.
"""

from dataclasses import dataclass
from typing import Dict, List, Tuple
import numpy as np


@dataclass
class OptimizationMetrics:
    retained_bins: int
    quantization_steps: int
    compression_ratio: float
    l2_error: float
    linf_error_bound: float
    objective_value: float


def compute_spectral_magnitudes(signal: np.ndarray) -> Tuple[np.ndarray, np.ndarray]:
    """Computes DFT magnitudes and phases ensuring Hermitian conjugate symmetry for real signals."""
    spectrum = np.fft.fft(signal)
    magnitudes = np.abs(spectrum)
    phases = np.angle(spectrum)
    return magnitudes, phases


def lagrangian_objective(
    magnitudes: np.ndarray,
    retained_indices: List[int],
    quantization_steps: int,
    lambda_l2: float,
    lambda_linf: float,
    target_compression_ratio: float,
) -> float:
    """Computes the Lagrangian value balancing L2 reconstruction loss,

    Hölder-derived L_infinity peak error bound, and target bit budget penalty.
    """
    total_bins = len(magnitudes)
    all_indices = set(range(total_bins))
    retained_set = set(retained_indices)
    discarded_set = all_indices - retained_set

    # 1. Truncation energy and quantization error approximation for L2
    discarded_energy = np.sum(magnitudes[list(discarded_set)] ** 2) if discarded_set else 0.0
    
    # Quantization noise floor per retained bin: delta_A^2 / 12
    a_max = np.max(magnitudes) if len(magnitudes) > 0 else 1.0
    delta_a = a_max / max(quantization_steps, 1)
    quantization_energy = len(retained_set) * (delta_a ** 2 / 12.0)
    
    l2_loss = (discarded_energy + quantization_energy) / total_bins

    # 2. Hölder L_infinity bound: (sum_{discarded} |X_k| + sum_{retained} |e_k|) / N
    discarded_l1 = np.sum(magnitudes[list(discarded_set)]) if discarded_set else 0.0
    quantization_l1 = len(retained_set) * (delta_a / 2.0)
    linf_bound = (discarded_l1 + quantization_l1) / total_bins

    # 3. Compression ratio penalty
    # Estimate bits: each retained conjugate pair stores magnitude and phase
    bits_uncompressed = total_bins * 64  # assuming float64 baseline
    bits_compressed = max(len(retained_set) * 2 * np.log2(max(quantization_steps, 2)), 1.0)
    achieved_ratio = bits_uncompressed / bits_compressed

    ratio_penalty = (max(0.0, target_compression_ratio - achieved_ratio)) ** 2

    # Total Lagrangian cost
    total_cost = l2_loss + (lambda_linf * linf_bound) + (lambda_l2 * ratio_penalty)
    return float(total_cost)


def optimize_truncation_and_quantization(
    signal: np.ndarray,
    target_compression_ratio: float = 4.0,
    lambda_l2: float = 1.0,
    lambda_linf: float = 0.5,
) -> OptimizationMetrics:
    """Performs grid search optimization over retained coefficient counts and

    quantization step depths to identify the Pareto-optimal parameter set.
    """
    n = len(signal)
    magnitudes, _ = compute_spectral_magnitudes(signal)
    
    half_n = n // 2
    # Sort positive frequency bins by descending magnitude
    ac_indices = np.arange(1, half_n)
    sorted_ac = ac_indices[np.argsort(-magnitudes[ac_indices])]

    best_objective = float("inf")
    best_config = OptimizationMetrics(
        retained_bins=0,
        quantization_steps=16,
        compression_ratio=1.0,
        l2_error=0.0,
        linf_error_bound=0.0,
        objective_value=float("inf"),
    )

    candidate_pair_counts = [2, 4, 8, 16, 32, half_n]
    candidate_q_steps = [16, 32, 64, 128, 256]

    for pairs in candidate_pair_counts:
        pairs = min(pairs, len(sorted_ac))
        retained_ac = set(sorted_ac[:pairs])
        
        # Build symmetric indices
        retained = {0}  # Always retain DC
        for k in retained_ac:
            retained.add(int(k))
            retained.add(int(n - k))
        if n % 2 == 0:
            retained.add(half_n)

        retained_list = sorted(list(retained))

        for q in candidate_q_steps:
            obj = lagrangian_objective(
                magnitudes,
                retained_list,
                q,
                lambda_l2,
                lambda_linf,
                target_compression_ratio,
            )

            bits_uncompressed = n * 64
            bits_compressed = max(len(retained_list) * 2 * np.log2(q), 1.0)
            ratio = bits_uncompressed / bits_compressed

            # Direct theoretical bounds
            a_max = np.max(magnitudes) if len(magnitudes) > 0 else 1.0
            delta_a = a_max / q
            discarded_indices = list(set(range(n)) - set(retained_list))
            
            l2_err = np.sqrt(
                (np.sum(magnitudes[discarded_indices] ** 2) + len(retained_list) * (delta_a ** 2 / 12.0)) / n
            )
            linf_bound = (np.sum(magnitudes[discarded_indices]) + len(retained_list) * (delta_a / 2.0)) / n

            if obj < best_objective:
                best_objective = obj
                best_config = OptimizationMetrics(
                    retained_bins=len(retained_list),
                    quantization_steps=q,
                    compression_ratio=float(ratio),
                    l2_error=float(l2_err),
                    linf_error_bound=float(linf_bound),
                    objective_value=float(obj),
                )

    return best_config
