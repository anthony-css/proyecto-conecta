import { LucideArrowLeft } from '@lucide/angular';
import { HttpErrorResponse } from '@angular/common/http';
import { AfterViewInit, Component, DestroyRef, ElementRef, inject, OnDestroy, signal, viewChild } from '@angular/core';
import { takeUntilDestroyed } from '@angular/core/rxjs-interop';
import { AbstractControl, FormBuilder, ReactiveFormsModule, Validators } from '@angular/forms';
import { ActivatedRoute, Router, RouterLink } from '@angular/router';
import { finalize, forkJoin, of } from 'rxjs';
import { CatalogoApi, Categoria, errorApi, Evento, EventoDatos } from './catalogo.api';
import { FichaEvento } from './ficha-evento';

function imagenValida(value: string): boolean {
  if (!value) return true;
  try {
    const url = new URL(value);
    return /^https?:\/\//i.test(value) && !!url.hostname && !url.username && !url.password;
  } catch {
    return false;
  }
}

function horaCompleta(hora: string): string {
  return hora.length === 5 ? hora + ':00' : hora;
}

function horarioValido(form: AbstractControl) {
  const { hora_inicio, hora_fin } = form.value;
  if (!hora_inicio || !hora_fin) return null;
  return horaCompleta(hora_fin) > horaCompleta(hora_inicio)
    ? null : { horario: true };
}

function coordenadasCompletas(form: AbstractControl) {
  const { latitud, longitud } = form.value;
  return (!!latitud && !longitud) || (!latitud && !!longitud)
    ? { coordenadasIncompletas: true } : null;
}

@Component({
  imports: [ReactiveFormsModule, RouterLink, LucideArrowLeft, FichaEvento],
  templateUrl: './evento-form.html',
  styleUrl: './evento-form.css',
})
export class EventoForm implements AfterViewInit, OnDestroy {
  private readonly api = inject(CatalogoApi);
  private readonly destroyRef = inject(DestroyRef);
  private readonly router = inject(Router);
  private readonly parametro = inject(ActivatedRoute).snapshot.paramMap.get('id');
  protected readonly id = this.parametro === null ? null : Number(this.parametro);
  protected readonly evento = signal<Evento | null>(null);
  protected readonly categorias = signal<Categoria[]>([]);
  protected readonly carga = signal(false);
  protected readonly listo = signal(false);
  protected readonly guardando = signal(false);
  protected readonly error = signal('');
  protected readonly conflicto = signal(false);
  protected readonly imagenRota = signal('');
  protected readonly mapaElement = viewChild<ElementRef<HTMLDivElement>>('mapaUbicacion');
  protected readonly mapaError = signal('');
  private mapa: any = null;
  private marcador: any = null;
  private leaflet: any = null;
  private mapaInicializado = false;
  protected readonly form = inject(FormBuilder).nonNullable.group({
    titulo: ['', [Validators.required, Validators.maxLength(120)]],
    descripcion: ['', Validators.required],
    id_categoria: ['', Validators.required],
    fecha: ['', Validators.required],
    hora_inicio: ['', Validators.required],
    hora_fin: ['', Validators.required],
    ubicacion: ['', [Validators.required, Validators.maxLength(150)]],
    direccion: ['', Validators.maxLength(200)],
    latitud: ['', [Validators.pattern(/^-?\d{1,2}(\.\d{1,7})?$/), Validators.min(-90), Validators.max(90)]],
    longitud: ['', [Validators.pattern(/^-?\d{1,3}(\.\d{1,7})?$/), Validators.min(-180), Validators.max(180)]],
    aforo: [20, [Validators.required, Validators.min(1), Validators.pattern(/^\d+$/), Validators.max(2147483647)]],
    destacado: false,
    imagen_url: ['', [
      Validators.maxLength(255),
      (control: AbstractControl<string>) => imagenValida(control.value.trim()) ? null : { url: true },
    ]],
  }, { validators: [horarioValido, coordenadasCompletas] });

  constructor() {
    this.cargar();
  }

  ngAfterViewInit(): void {
    void this.inicializarMapa();
  }

  ngOnDestroy(): void {
    this.mapa?.remove();
    this.mapa = null;
  }

  protected cargar(): void {
    if (this.id !== null && (!Number.isSafeInteger(this.id) || this.id <= 0 || this.id > 2147483647)) {
      this.error.set('El identificador del evento no es válido.');
      return;
    }

    this.carga.set(true);
    this.listo.set(false);
    this.error.set('');
    forkJoin({
      categorias: this.api.categorias(),
      evento: this.id === null ? of(null) : this.api.evento(this.id),
    }).pipe(
      takeUntilDestroyed(this.destroyRef),
      finalize(() => this.carga.set(false)),
    ).subscribe({
      next: ({ categorias, evento }) => {
        this.categorias.set(categorias.filter((categoria) => categoria.activo));
        this.evento.set(evento);
        if (evento) {
          this.form.reset({
            ...evento,
            id_categoria: String(evento.categoria.id_categoria),
            direccion: evento.direccion ?? '',
            latitud: evento.latitud === null ? '' : String(evento.latitud),
            longitud: evento.longitud === null ? '' : String(evento.longitud),
            imagen_url: evento.imagen_url ?? '',
          });
        }
        this.actualizarMarcadorDesdeFormulario();
        this.conflicto.set(false);
        this.imagenRota.set('');
        this.listo.set(true);
      },
      error: (error) => this.error.set(errorApi(error, 'No se pudo cargar el formulario.')),
    });
  }

  protected categoriaActualInactiva(id: number): boolean {
    return !this.categorias().some((categoria) => categoria.id_categoria === id);
  }

  protected lectura(): boolean {
    const estado = this.evento()?.estado;
    return estado === 'REALIZADO' || estado === 'CANCELADO' || estado === 'INACTIVO';
  }

  protected imagenMostrada(): string | null {
    const control = this.form.controls.imagen_url;
    return control.valid ? control.value.trim() || null : null;
  }

  protected async inicializarMapa(): Promise<void> {
    if (this.mapaInicializado || !this.mapaElement()) return;
    this.mapaInicializado = true;
    try {
      const leaflet = await this.cargarLeaflet();
      if (!this.mapaElement()) return;
      this.leaflet = leaflet;
      const latitud = Number(this.form.controls.latitud.value);
      const longitud = Number(this.form.controls.longitud.value);
      const centro: [number, number] = this.coordenadaValida(latitud, longitud)
        ? [latitud, longitud]
        : [-12.0464, -77.0428];
      this.mapa = leaflet.map(this.mapaElement()!.nativeElement, {
        scrollWheelZoom: false,
        dragging: !this.lectura(),
        doubleClickZoom: !this.lectura(),
        touchZoom: !this.lectura(),
        boxZoom: !this.lectura(),
        keyboard: !this.lectura(),
      }).setView(centro, 13);
      leaflet.tileLayer('https://{s}.tile.openstreetmap.org/{z}/{x}/{y}.png', {
        attribution: '&copy; <a href="https://www.openstreetmap.org/copyright">OpenStreetMap</a>',
        maxZoom: 19,
      }).addTo(this.mapa);
      if (!this.lectura()) {
        this.mapa.on('click', (evento: any) => this.seleccionarCoordenada(evento.latlng.lat, evento.latlng.lng));
      }
      this.actualizarMarcadorDesdeFormulario();
      requestAnimationFrame(() => this.mapa?.invalidateSize());
    } catch {
      this.mapaError.set('No se pudo cargar el mapa. Puedes ingresar las coordenadas manualmente.');
    }
  }

  private cargarLeaflet(): Promise<any> {
    const ventana = window as typeof window & { L?: any; leafletLoading?: Promise<any> };
    if (ventana.L?.map) return Promise.resolve(ventana.L);
    if (ventana.leafletLoading) return ventana.leafletLoading;
    ventana.leafletLoading = new Promise((resolve, reject) => {
      const css = document.createElement('link');
      css.rel = 'stylesheet';
      css.href = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.css';
      css.crossOrigin = 'anonymous';
      if (!document.querySelector('link[href="https://unpkg.com/leaflet@1.9.4/dist/leaflet.css"]')) {
        document.head.append(css);
      }
      const script = document.createElement('script');
      script.src = 'https://unpkg.com/leaflet@1.9.4/dist/leaflet.js';
      script.crossOrigin = 'anonymous';
      script.onload = () => ventana.L?.map ? resolve(ventana.L) : reject(new Error('Leaflet no está disponible.'));
      script.onerror = () => reject(new Error('No se pudo descargar Leaflet.'));
      document.head.append(script);
    });
    return ventana.leafletLoading;
  }

  protected limpiarCoordenadas(): void {
    this.form.controls.latitud.setValue('');
    this.form.controls.longitud.setValue('');
    this.marcador?.remove();
    this.marcador = null;
  }

  protected actualizarMapaDesdeCampos(): void {
    this.actualizarMarcadorDesdeFormulario();
  }

  private seleccionarCoordenada(latitud: number, longitud: number): void {
    this.form.controls.latitud.setValue(latitud.toFixed(7));
    this.form.controls.longitud.setValue(longitud.toFixed(7));
    this.form.controls.latitud.markAsDirty();
    this.form.controls.longitud.markAsDirty();
    this.actualizarMarcador(latitud, longitud, true);
  }

  private actualizarMarcadorDesdeFormulario(): void {
    const latitud = Number(this.form.controls.latitud.value);
    const longitud = Number(this.form.controls.longitud.value);
    if (this.coordenadaValida(latitud, longitud)) this.actualizarMarcador(latitud, longitud, false);
  }

  private actualizarMarcador(latitud: number, longitud: number, centrar: boolean): void {
    if (!this.mapa || !this.leaflet) return;
    const posicion: [number, number] = [latitud, longitud];
    if (this.marcador) this.marcador.setLatLng(posicion);
    else this.marcador = this.leaflet.marker(posicion, { draggable: true }).addTo(this.mapa);
    this.marcador.off('dragend');
    this.marcador.on('dragend', () => {
      const punto = this.marcador?.getLatLng();
      if (punto) this.seleccionarCoordenada(punto.lat, punto.lng);
    });
    if (centrar) this.mapa.setView(posicion, Math.max(this.mapa.getZoom(), 15));
  }

  private coordenadaValida(latitud: number, longitud: number): boolean {
    return Number.isFinite(latitud) && Number.isFinite(longitud) &&
      latitud >= -90 && latitud <= 90 && longitud >= -180 && longitud <= 180;
  }

  protected guardar(): void {
    if (this.guardando() || !this.listo() || this.lectura() || this.conflicto()) return;
    const datos = this.form.getRawValue();
    const idCategoria = Number(datos.id_categoria);
    if (this.form.invalid || !datos.titulo.trim() || !datos.descripcion.trim() ||
        !datos.ubicacion.trim() || !this.categorias().some((item) => item.id_categoria === idCategoria)) {
      this.form.markAllAsTouched();
      this.error.set(this.form.hasError('coordenadasIncompletas')
        ? 'Ingresa ambas coordenadas o selecciona un punto en el mapa.'
        : 'Revisa los campos obligatorios, el horario, la categoría activa y la URL de imagen.');
      return;
    }

    const evento: EventoDatos = {
      ...datos,
      id_categoria: idCategoria,
      titulo: datos.titulo.trim(),
      descripcion: datos.descripcion.trim(),
      ubicacion: datos.ubicacion.trim(),
      direccion: datos.direccion.trim() || null,
      imagen_url: datos.imagen_url.trim() || null,
      hora_inicio: horaCompleta(datos.hora_inicio),
      hora_fin: horaCompleta(datos.hora_fin),
      latitud: datos.latitud.trim() ? Number(datos.latitud) : null,
      longitud: datos.longitud.trim() ? Number(datos.longitud) : null,
      version: this.evento()?.version,
    };
    this.error.set('');
    this.guardando.set(true);
    this.api.guardarEvento(evento, this.id ?? undefined).pipe(
      takeUntilDestroyed(this.destroyRef),
      finalize(() => this.guardando.set(false)),
    ).subscribe({
      next: () => void this.router.navigate(['/eventos'], {
        info: { aviso: this.id === null ? 'Borrador creado.' : 'Evento actualizado.' },
      }),
      error: (error: unknown) => {
        if (error instanceof HttpErrorResponse && error.error?.codigo === 'VERSION_CONFLICTO') {
          this.conflicto.set(true);
          this.error.set('Otro cambio se guardó primero. Recarga la versión actual antes de volver a editar.');
        } else {
          this.error.set(errorApi(error, 'No se pudo guardar el evento.'));
        }
      },
    });
  }
}
