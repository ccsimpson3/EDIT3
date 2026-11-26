import { Component, input } from '@angular/core';

@Component({
  selector: 'app-card',
  template: `
    <div class="card">
      <h2>{{ title() }}</h2>
    </div>
  `,
  styles: `
    .card {
      padding: 1rem;
    }
  `,
})
export class CardComponent {
  title = input('');
}
