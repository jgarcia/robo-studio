import { describe, expect, it } from 'vitest'
import { buildCell, BOX_SIZE, CONVEYOR, PICK_X } from './cell'

const run = (cell: ReturnType<typeof buildCell>, seconds: number) => {
  for (let t = 0; t < seconds; t += 1 / 60) cell.update(1 / 60)
}

const onBelt = (y: number) => Math.abs(y - (CONVEYOR.surface + BOX_SIZE / 2)) < 1e-6

describe('buildCell feeder', () => {
  it('feeds a burst of boxes onto the belt one at a time instead of off its end', () => {
    const cell = buildCell()
    for (let i = 0; i < 6; i++) cell.addBox()
    expect(cell.boxes.length + cell.queued).toBe(6)

    run(cell, 30)

    expect(cell.queued).toBe(0)
    expect(cell.boxes).toHaveLength(6)
    for (const box of cell.boxes) {
      expect(onBelt(box.mesh.position.y)).toBe(true)
      expect(box.mesh.position.x).toBeGreaterThanOrEqual(CONVEYOR.x - CONVEYOR.length / 2)
    }
    const xs = cell.boxes.map((b) => b.mesh.position.x).sort((a, b) => b - a)
    expect(xs[0]).toBeCloseTo(PICK_X, 9)
    cell.dispose()
  })

  it('brings the next box up to the stop once the one there is taken', () => {
    const cell = buildCell()
    for (let i = 0; i < 4; i++) cell.addBox()
    run(cell, 30)

    for (let taken = 0; taken < 4; taken++) {
      const head = cell.boxes.find((b) => !b.held && Math.abs(b.mesh.position.x - PICK_X) < 1e-9)
      expect(head, `box ${taken + 1} at the stop`).toBeDefined()
      // Gripped and lifted clear, as a pick does; gripped alone it still
      // blocks the stop.
      head!.held = true
      run(cell, 2)
      expect(cell.boxes.filter((b) => !b.held && Math.abs(b.mesh.position.x - PICK_X) < 1e-9)).toHaveLength(0)
      head!.mesh.position.y += 0.1
      run(cell, 3)
    }
    cell.dispose()
  })

  it('forgets queued boxes on clear', () => {
    const cell = buildCell()
    for (let i = 0; i < 5; i++) cell.addBox()
    cell.clearBoxes()
    run(cell, 10)
    expect(cell.boxes).toHaveLength(0)
    expect(cell.queued).toBe(0)
    cell.dispose()
  })
})
